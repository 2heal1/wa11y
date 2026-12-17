#!/usr/bin/env python3
"""
Reproducible Browser Use baseline benchmark for GoogleChromeLabs/webmcp-tools
(demos/react-flightsearch).

Requirements:
  pip install "browser-use>=1.0.0"

Usage:
  DEEPSEEK_API_KEY="sk-..." \
  WEBMCP_FLIGHTSEARCH_DIST="/path/to/webmcp-tools/demos/react-flightsearch/dist" \
  python3 benchmarks/webmcp-comparison/run-browser-use-bench.py
"""
import asyncio
import functools
import http.server
import json
import logging
import os
import re
import shutil
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
from pathlib import Path

os.environ.setdefault("ANONYMIZED_TELEMETRY", "false")
logging.basicConfig(level=logging.WARNING)
for noisy in ("browser_use", "httpx", "httpcore", "websockets"):
    logging.getLogger(noisy).setLevel(logging.WARNING)

import websockets
from browser_use import Agent, Browser
from browser_use.llm import ChatOpenAI

SCRIPT_DIR = Path(__file__).resolve().parent
FLIGHT_DIST = os.environ.get(
    "WEBMCP_FLIGHTSEARCH_DIST",
    str((SCRIPT_DIR / "../../../webmcp-tools/demos/react-flightsearch/dist").resolve()),
)
OUT_PATH = Path(
    os.environ.get(
        "BROWSER_USE_OUT",
        str(SCRIPT_DIR / "results/browser-use-flightsearch.json"),
    )
)
API_KEY = os.environ.get("DEEPSEEK_API_KEY", "").strip()
MODEL = os.environ.get("DEEPSEEK_MODEL", "deepseek-flash").strip()
BASE_URL = os.environ.get("DEEPSEEK_BASE_URL", "https://api.deepseek.com/v1").strip()
MAX_STEPS = int(os.environ.get("BROWSER_USE_MAX_STEPS", "20"))


def find_chrome() -> str:
    env_path = os.environ.get("CHROME_PATH", "").strip()
    if env_path and Path(env_path).is_file():
        return env_path
    candidates = [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        shutil.which("google-chrome"),
        shutil.which("chromium"),
        shutil.which("chromium-browser"),
    ]
    for c in candidates:
        if c and Path(c).is_file():
            return c
    raise FileNotFoundError(
        "Chrome/Chromium executable not found. Set CHROME_PATH to a Chromium binary."
    )


class SpaHandler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        parsed = urllib.parse.urlsplit(self.path)
        rel = urllib.parse.unquote(parsed.path).lstrip("/")
        if not rel:
            rel = "index.html"
        target = os.path.join(self.directory, rel)
        if not os.path.exists(target) or os.path.isdir(target):
            self.path = "/index.html"
        return super().do_GET()

    def log_message(self, format, *args):
        pass


class ThreadedHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start_spa_server(root_dir: str):
    port = free_port()
    handler = functools.partial(SpaHandler, directory=root_dir)
    srv = ThreadedHTTPServer(("127.0.0.1", port), handler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, port


def wait_cdp(port: int, timeout: float = 15.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/version", timeout=1) as r:
                return json.loads(r.read())
        except Exception:
            time.sleep(0.15)
    raise RuntimeError(f"Chrome CDP did not start on port {port}")


async def cdp_eval(port: int, expr: str, url_hint: str = "127.0.0.1"):
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=3) as r:
        targets = json.loads(r.read())
    pages = [t for t in targets if t.get("type") == "page" and url_hint in t.get("url", "")]
    if not pages:
        pages = [t for t in targets if t.get("type") == "page"]
    if not pages:
        raise RuntimeError("No page target found in Chrome CDP")
    ws_url = pages[0]["webSocketDebuggerUrl"]
    async with websockets.connect(ws_url, max_size=20 * 1024 * 1024) as ws:
        await ws.send(
            json.dumps(
                {
                    "id": 1,
                    "method": "Runtime.evaluate",
                    "params": {"expression": expr, "returnByValue": True, "awaitPromise": True},
                }
            )
        )
        while True:
            msg = json.loads(await ws.recv())
            if msg.get("id") == 1:
                if "exceptionDetails" in msg.get("result", {}):
                    raise RuntimeError(f"JS exception: {msg['result']['exceptionDetails']}")
                return msg.get("result", {}).get("result", {}).get("value")


INSPECT_FLIGHT_JS = r"""(() => {
  const hash = window.location.hash || "#/";
  const queryStr = hash.includes("?") ? hash.slice(hash.indexOf("?") + 1) : "";
  const params = Object.fromEntries(new URLSearchParams(queryStr).entries());
  const cards = Array.from(document.querySelectorAll(".flight-card")).map((card) => {
    const airline = (card.querySelector(".airline")?.textContent || "").trim();
    const depTime = (card.querySelector(".departure .time")?.textContent || "").trim();
    const origin = (card.querySelector(".departure .airport")?.textContent || "").trim();
    const arrTime = (card.querySelector(".arrival .time")?.textContent || "").trim();
    const dest = (card.querySelector(".arrival .airport")?.textContent || "").trim();
    const stopsText = (card.querySelector(".stops")?.textContent || "").trim();
    const stopsMatch = stopsText.match(/(\d+)/);
    const stops = stopsMatch ? Number(stopsMatch[1]) : -1;
    const priceText = (card.querySelector(".price")?.textContent || "").trim();
    const price = Number(priceText.replace(/[^0-9.]/g, ""));
    return { airline, depTime, origin, arrTime, dest, stops, price };
  });
  const filterPills = Array.from(document.querySelectorAll(".filter-pill")).map((p) =>
    (p.textContent || "").replace(/x$/, "").trim(),
  );
  const sliderLabels = Array.from(document.querySelectorAll(".filter-group")).map((g) => ({
    title: (g.querySelector("h3")?.textContent || "").trim(),
    labels: Array.from(g.querySelectorAll(".slider-labels span")).map((s) =>
      (s.textContent || "").trim(),
    ),
  }));
  const headerText = (document.querySelector(".header")?.textContent || "").replace(/\s+/g, " ").trim();
  return { hash, params, cards, filterPills, sliderLabels, headerText };
})()"""


def time_to_minutes(hhmm: str) -> int:
    h, m = hhmm.split(":")
    return int(h) * 60 + int(m)


def verify_flight(task_id: str, dom: dict, output: str):
    p = dom.get("params", {})
    cards = dom.get("cards", [])
    pills = dom.get("filterPills", [])
    sliders = dom.get("sliderLabels", [])

    if task_id == "t1-search-roundtrip":
        route_ok = (
            p.get("origin") == "LON"
            and p.get("destination") == "NYC"
            and p.get("tripType") == "round-trip"
            and p.get("outboundDate") == "2026-01-20"
            and p.get("inboundDate") == "2026-01-27"
            and p.get("passengers") == "2"
        )
        min_price = min((c["price"] for c in cards), default=-1)
        count_ok = str(len(cards)) in output
        price_ok = min_price > 0 and str(min_price) in output
        return (
            route_ok and len(cards) > 0 and count_ok and price_ok,
            f"routeOk={route_ok}, cards={len(cards)}, minPrice=${min_price}, countOk={count_ok}, priceOk={price_ok}",
        )

    if task_id == "t2-filter-multicondition":
        ps = next((s for s in sliders if s["title"] == "Price"), None)
        max_ok = bool(ps and len(ps["labels"]) > 1 and ps["labels"][1] == "$600")
        all_match = all(
            c["stops"] == 0
            and ("Delta" in c["airline"] or "American" in c["airline"])
            and c["price"] <= 600
            for c in cards
        )
        pills_ok = "Nonstop" in pills and "DL" in pills and "AA" in pills
        count_ok = str(len(cards)) in output
        return (
            max_ok and all_match and pills_ok and count_ok,
            f"maxPrice={ps['labels'] if ps else None}, pills={pills}, cards={len(cards)}, allMatch={all_match}, countOk={count_ok}",
        )

    if task_id == "t3-filter-time-slider":
        ds = next((s for s in sliders if s["title"] == "Departure Time"), None)
        range_ok = bool(
            ds and len(ds["labels"]) > 1 and ds["labels"][0] == "09:00" and ds["labels"][1] == "17:00"
        )
        all_win = all(540 <= time_to_minutes(c["depTime"]) <= 1020 for c in cards) if cards else False
        count_ok = str(len(cards)) in output
        return (
            range_ok and all_win and len(cards) > 0 and count_ok,
            f"depSlider={ds['labels'] if ds else None}, cards={len(cards)}, allInWindow={all_win}, countOk={count_ok}",
        )

    if task_id == "t4-filter-origin-lhr":
        all_lhr = len(cards) > 0 and all(c["origin"] == "LHR" for c in cards)
        cheapest = min(cards, key=lambda c: c["price"]) if cards else None
        price_ok = bool(cheapest and str(cheapest["price"]) in output)
        airline_ok = bool(
            cheapest and cheapest["airline"].split(" ")[0].lower() in output.lower()
        )
        return (
            all_lhr and price_ok and airline_ok,
            f"cards={len(cards)}, allLhr={all_lhr}, cheapest={cheapest['airline'] if cheapest else None} ${cheapest['price'] if cheapest else None}, priceOk={price_ok}, airlineOk={airline_ok}",
        )

    if task_id == "t5-search-filter-reset":
        route_ok = (
            p.get("origin") == "SFO"
            and p.get("destination") == "RIO"
            and p.get("tripType") == "one-way"
            and p.get("outboundDate") == "2026-05-12"
        )
        cleared = len(pills) == 0
        total_count = len(cards)
        nonstop_count = sum(1 for c in cards if c["stops"] == 0)
        has_total = str(total_count) in output
        has_nonstop = str(nonstop_count) in output
        return (
            route_ok and cleared and total_count > 0 and has_total and has_nonstop,
            f"routeOk={route_ok}, cleared={cleared}, nonstop={nonstop_count}, total={total_count}, hasNonstop={has_nonstop}, hasTotal={has_total}",
        )

    if task_id == "t6-ood-read-header-state":
        min_price = min((c["price"] for c in cards), default=-1)
        has_pax = bool(re.search(r"\b3\b", output))
        has_rt = bool(re.search(r"round[-\s]?trip", output, re.I))
        has_out = bool(re.search(r"2026-03-15|March\s+15,?\s+2026", output, re.I))
        has_in = bool(re.search(r"2026-03-22|March\s+22,?\s+2026", output, re.I))
        has_dates = has_out and has_in
        has_min = min_price > 0 and str(min_price) in output
        return (
            has_pax and has_rt and has_dates and has_min,
            f"hasPax={has_pax}, hasRT={has_rt}, hasDates={has_dates}, hasMin(${min_price})={has_min}",
        )

    raise ValueError(f"Unknown task_id: {task_id}")


LON_NYC_RESULTS = "#/results?origin=LON&destination=NYC&tripType=round-trip&outboundDate=2026-01-20&inboundDate=2026-01-27&passengers=2"

TASKS = [
    (
        "t1-search-roundtrip",
        "#/",
        "Search for a round-trip flight from LON to NYC departing on 2026-01-20 and returning on 2026-01-27 for 2 passengers. Then report how many flights were found and the cheapest price.",
    ),
    (
        "t2-filter-multicondition",
        LON_NYC_RESULTS,
        "Filter the flights so I only see Nonstop flights operated by Delta Air Lines (DL) or American Airlines (AA) with price at most $600. Tell me how many matching flights are shown.",
    ),
    (
        "t3-filter-time-slider",
        LON_NYC_RESULTS,
        "Filter to show only flights departing between 09:00 and 17:00 (540 to 1020 minutes). Tell me how many flights match.",
    ),
    (
        "t4-filter-origin-lhr",
        LON_NYC_RESULTS,
        "Show only flights departing from Heathrow (LHR) and tell me the cheapest matching flight's airline and price.",
    ),
    (
        "t5-search-filter-reset",
        "#/",
        "Search one-way flights from SFO to RIO on 2026-05-12 for 1 passenger. Then filter to Nonstop flights only, note the exact count of nonstop flights, and finally reset/clear all filters so all flights are shown again. Report both the nonstop count and the total count after reset.",
    ),
    (
        "t6-ood-read-header-state",
        "#/results?origin=LON&destination=NYC&tripType=round-trip&outboundDate=2026-03-15&inboundDate=2026-03-22&passengers=3",
        "Without starting a new search, tell me from the current page: (1) how many passengers this search is for, (2) whether it is one-way or round-trip, (3) the outbound and inbound dates, and (4) the cheapest flight price currently listed.",
    ),
]


def count_images(messages) -> int:
    n = 0
    for m in messages or []:
        for part in getattr(m, "parts", []) or []:
            content = getattr(part, "content", None)
            if isinstance(content, list):
                for item in content:
                    if hasattr(item, "media_type") and str(
                        getattr(item, "media_type", "")
                    ).startswith("image/"):
                        n += 1
    return n


async def run_one(chrome_path: str, task_id: str, url: str, prompt: str):
    cdp_port = free_port()
    tmpdir = tempfile.mkdtemp(prefix=f"bu-{task_id}-")
    proc = subprocess.Popen(
        [
            chrome_path,
            "--headless=new",
            "--disable-gpu",
            "--no-first-run",
            "--no-default-browser-check",
            "--window-size=1440,900",
            f"--remote-debugging-port={cdp_port}",
            f"--user-data-dir={tmpdir}",
            url,
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        wait_cdp(cdp_port)
        await asyncio.sleep(1.0)
        for _ in range(10):
            try:
                if await cdp_eval(cdp_port, "document.readyState") == "complete":
                    break
            except Exception:
                pass
            await asyncio.sleep(0.25)

        llm = ChatOpenAI(model=MODEL, api_key=API_KEY, base_url=BASE_URL)
        browser = Browser(cdp_url=f"http://127.0.0.1:{cdp_port}", keep_alive=True)
        full_task = (
            f"The target web page is already open at {url} in the current browser tab. "
            f"Use that open tab to complete the request.\n\n{prompt}"
        )
        agent = Agent(
            task=full_task,
            llm=llm,
            browser=browser,
            judge=False,
            highlight_actions=False,
        )
        t0 = time.perf_counter()
        res = await agent.run(max_steps=MAX_STEPS, timeout=180)
        wall_s = time.perf_counter() - t0
        output = res.text or ""
        usage = dict(res.usage or {})
        inp = int(usage.get("input", 0))
        out = int(usage.get("output", 0))
        images_sent = count_images(res.messages)

        try:
            dom = await cdp_eval(cdp_port, INSPECT_FLIGHT_JS)
            passed, detail = verify_flight(task_id, dom, output)
        except Exception as e:
            passed, detail = False, f"verify_error: {e}"

        try:
            await browser.stop()
        except Exception:
            pass

        row = {
            "taskId": task_id,
            "status": res.status,
            "passed": passed,
            "detail": detail,
            "durationS": round(res.duration_s, 2),
            "wallS": round(wall_s, 2),
            "steps": res.steps,
            "requests": int(usage.get("requests", res.steps)),
            "inputTokens": inp,
            "outputTokens": out,
            "cacheReadTokens": int(usage.get("cache_read", 0)),
            "totalTokens": inp + out,
            "imagesSent": images_sent,
            "error": res.error,
            "output": output[:500],
        }
        print(
            f"[BrowserUse] {task_id}: {'PASS' if passed else 'FAIL'} | "
            f"{row['durationS']:.2f}s | steps={row['steps']} | tok={row['totalTokens']} "
            f"(in={inp}, out={out}, imgs={images_sent}) | {detail}",
            flush=True,
        )
        return row
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        shutil.rmtree(tmpdir, ignore_errors=True)


async def main():
    if not API_KEY:
        print("Missing DEEPSEEK_API_KEY environment variable.", file=sys.stderr)
        sys.exit(1)
    if not Path(FLIGHT_DIST).is_dir():
        print(
            f"Built react-flightsearch dist directory not found: {FLIGHT_DIST}\n"
            "Clone https://github.com/GoogleChromeLabs/webmcp-tools, build demos/react-flightsearch, "
            "and pass WEBMCP_FLIGHTSEARCH_DIST.",
            file=sys.stderr,
        )
        sys.exit(1)

    chrome_path = find_chrome()
    import importlib.metadata

    try:
        bu_ver = importlib.metadata.version("browser-use")
    except Exception:
        bu_ver = "unknown"

    srv, port = start_spa_server(FLIGHT_DIST)
    try:
        results = []
        for tid, h, prompt in TASKS:
            url = f"http://127.0.0.1:{port}/{h}"
            results.append(await run_one(chrome_path, tid, url, prompt))
        summary = {
            "engine": f"browser-use@{bu_ver}",
            "mode": "default (use_vision=True, judge=False)",
            "model": MODEL,
            "suite": "flightsearch",
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "passedCount": sum(1 for r in results if r["passed"]),
            "totalCount": len(results),
            "totalDurationS": round(sum(r["durationS"] for r in results), 2),
            "totalSteps": sum(r["steps"] for r in results),
            "totalInputTokens": sum(r["inputTokens"] for r in results),
            "totalOutputTokens": sum(r["outputTokens"] for r in results),
            "totalTokens": sum(r["totalTokens"] for r in results),
            "results": results,
        }
        OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
        OUT_PATH.write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"\nSaved to {OUT_PATH}", flush=True)
    finally:
        srv.shutdown()


if __name__ == "__main__":
    asyncio.run(main())
