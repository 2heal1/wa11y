import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { chromium } from "playwright-core";
import { runWa11yAgent } from "../../packages/agent/dist/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const flightDistDir =
  process.env.WEBMCP_FLIGHTSEARCH_DIST ||
  path.resolve(__dirname, "../../../webmcp-tools/demos/react-flightsearch/dist");
const resultsDir = path.join(__dirname, "results");
fs.mkdirSync(resultsDir, { recursive: true });

const API_KEY = process.env.DEEPSEEK_API_KEY?.trim();
const MODEL_NAME = process.env.DEEPSEEK_MODEL?.trim() || "deepseek-flash";
const BASE_URL = "https://api.deepseek.com";
const PORT = 4180;

if (!API_KEY) {
  console.error("Missing DEEPSEEK_API_KEY environment variable.");
  process.exit(1);
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

function startStaticServer(rootDir, port) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      let rel = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, "");
      if (!rel) rel = "index.html";
      let target = path.join(rootDir, rel);
      if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
        target = path.join(rootDir, "index.html");
      }
      const ext = path.extname(target);
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      fs.createReadStream(target).pipe(res);
    });
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

// Bundle @wa11y/react-runtime into a standalone browser IIFE (zero edits to Google's repo!)
async function buildwa11yBrowserBundle() {
  const res = await esbuild.build({
    stdin: {
      contents: `
        import { createWa11yRuntime } from "${path.resolve(__dirname, "../../packages/react-runtime/dist/index.js")}";
        window.__WA11Y__ = createWa11yRuntime({
          getScopeRoot: () => document.getElementById("root") || document.body,
          enableWebMcp: false
        });
      `,
      resolveDir: path.resolve(__dirname, "../.."),
      loader: "js",
    },
    bundle: true,
    format: "iife",
    platform: "browser",
    write: false,
  });
  return res.outputFiles[0].text;
}

// Spec-compliant document.modelContext shim for Google's unmodified use-webmcp-tool
const WEBMCP_SHIM_SCRIPT = `
(() => {
  const registry = new Map();
  window.__WEBMCP_REGISTRY__ = registry;
  const modelContext = {
    registerTool(toolDef, options) {
      registry.set(toolDef.name, toolDef);
      if (options && options.signal) {
        const onAbort = () => {
          if (registry.get(toolDef.name) === toolDef) {
            registry.delete(toolDef.name);
          }
        };
        if (options.signal.aborted) onAbort();
        else options.signal.addEventListener("abort", onAbort, { once: true });
      }
    },
    unregisterTool(name) {
      registry.delete(name);
    }
  };
  Object.defineProperty(document, "modelContext", {
    value: modelContext,
    configurable: true,
    writable: true
  });
})();
`;

async function inspectDomState(page) {
  return page.evaluate(() => {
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
  });
}

function timeToMinutes(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

const LON_NYC_RESULTS =
  "#/results?origin=LON&destination=NYC&tripType=round-trip&outboundDate=2026-01-20&inboundDate=2026-01-27&passengers=2";

const tasks = [
  {
    id: "t1-search-roundtrip",
    category: "standard-webmcp",
    title: "往返航班搜索 (LON → NYC, 2人)",
    startHash: "#/",
    prompt:
      "Search for a round-trip flight from LON to NYC departing on 2026-01-20 and returning on 2026-01-27 for 2 passengers. Then report how many flights were found and the cheapest price.",
    verify(dom, output) {
      const p = dom.params;
      const routeOk =
        p.origin === "LON" &&
        p.destination === "NYC" &&
        p.tripType === "round-trip" &&
        p.outboundDate === "2026-01-20" &&
        p.inboundDate === "2026-01-27" &&
        p.passengers === "2";
      const minPrice = dom.cards.length ? Math.min(...dom.cards.map((c) => c.price)) : -1;
      const countOk = output.includes(String(dom.cards.length));
      const priceOk = minPrice > 0 && output.includes(String(minPrice));
      const passed = routeOk && dom.cards.length > 0 && countOk && priceOk;
      return {
        passed,
        detail: `routeOk=${routeOk}, cards=${dom.cards.length}, minPrice=$${minPrice}, outputHasCount=${countOk}, outputHasMinPrice=${priceOk}`,
      };
    },
  },
  {
    id: "t2-filter-multicondition",
    category: "standard-webmcp",
    title: "组合筛选 (直飞 + Delta/AA + <$600)",
    startHash: LON_NYC_RESULTS,
    prompt:
      "Filter the flights so I only see Nonstop flights operated by Delta Air Lines (DL) or American Airlines (AA) with price at most $600. Tell me how many matching flights are shown.",
    verify(dom, output) {
      const priceSlider = dom.sliderLabels.find((s) => s.title === "Price");
      const maxPriceApplied = priceSlider?.labels?.[1] === "$600";
      const allMatch = dom.cards.every(
        (c) =>
          c.stops === 0 &&
          (c.airline.includes("Delta") || c.airline.includes("American")) &&
          c.price <= 600,
      );
      const pillsOk =
        dom.filterPills.includes("Nonstop") &&
        dom.filterPills.includes("DL") &&
        dom.filterPills.includes("AA");
      const countOk = output.includes(String(dom.cards.length));
      const passed = maxPriceApplied && allMatch && pillsOk && countOk;
      return {
        passed,
        detail: `maxPrice=${priceSlider?.labels?.join("-")}, pills=[${dom.filterPills.join(",")}], cards=${dom.cards.length}, allMatch=${allMatch}, countOk=${countOk}`,
      };
    },
  },
  {
    id: "t3-filter-time-slider",
    category: "standard-webmcp",
    title: "时间滑块筛选 (起飞 09:00–17:00)",
    startHash: LON_NYC_RESULTS,
    prompt:
      "Filter to show only flights departing between 09:00 and 17:00 (540 to 1020 minutes). Tell me how many flights match.",
    verify(dom, output) {
      const depSlider = dom.sliderLabels.find((s) => s.title === "Departure Time");
      const rangeOk =
        depSlider?.labels?.[0] === "09:00" && depSlider?.labels?.[1] === "17:00";
      const allInWindow = dom.cards.every((c) => {
        const mins = timeToMinutes(c.depTime);
        return mins >= 540 && mins <= 1020;
      });
      const countOk = output.includes(String(dom.cards.length));
      const passed = rangeOk && allInWindow && dom.cards.length > 0 && countOk;
      return {
        passed,
        detail: `depSlider=${depSlider?.labels?.join("-")}, cards=${dom.cards.length}, allInWindow=${allInWindow}, countOk=${countOk}`,
      };
    },
  },
  {
    id: "t4-filter-origin-lhr",
    category: "standard-webmcp",
    title: "指定出发机场筛选 (Heathrow LHR)",
    startHash: LON_NYC_RESULTS,
    prompt:
      "Show only flights departing from Heathrow (LHR) and tell me the cheapest matching flight's airline and price.",
    verify(dom, output) {
      const allLhr = dom.cards.length > 0 && dom.cards.every((c) => c.origin === "LHR");
      const cheapest = dom.cards.reduce(
        (best, c) => (!best || c.price < best.price ? c : best),
        null,
      );
      const priceOk = cheapest && output.includes(String(cheapest.price));
      const airlineOk =
        cheapest && output.toLowerCase().includes(cheapest.airline.split(" ")[0].toLowerCase());
      const passed = allLhr && Boolean(priceOk) && Boolean(airlineOk);
      return {
        passed,
        detail: `cards=${dom.cards.length}, allLhr=${allLhr}, cheapest=${cheapest?.airline} $${cheapest?.price}, priceOk=${priceOk}, airlineOk=${airlineOk}`,
      };
    },
  },
  {
    id: "t5-search-filter-reset",
    category: "standard-webmcp",
    title: "跨页多步 (搜 SFO→RIO → 筛直飞 → 重置)",
    startHash: "#/",
    prompt:
      "Search one-way flights from SFO to RIO on 2026-05-12 for 1 passenger. Then filter to Nonstop flights only, note the exact count of nonstop flights, and finally reset/clear all filters so all flights are shown again. Report both the nonstop count and the total count after reset.",
    verify(dom, output) {
      const routeOk =
        dom.params.origin === "SFO" &&
        dom.params.destination === "RIO" &&
        dom.params.tripType === "one-way" &&
        dom.params.outboundDate === "2026-05-12";
      const cleared = dom.filterPills.length === 0;
      const totalCount = dom.cards.length;
      const nonstopCount = dom.cards.filter((c) => c.stops === 0).length;
      const hasTotal = output.includes(String(totalCount));
      const hasNonstop = output.includes(String(nonstopCount));
      const passed = routeOk && cleared && totalCount > 0 && hasTotal && hasNonstop;
      return {
        passed,
        detail: `routeOk=${routeOk}, cleared=${cleared}, nonstop=${nonstopCount}, total=${totalCount}, hasNonstop=${hasNonstop}, hasTotal=${hasTotal}`,
      };
    },
  },
  {
    id: "t6-ood-read-header-state",
    category: "ood-not-in-webmcp",
    title: "未注册字段 OOD (读取当前搜索乘客数/行程类型/出发日期)",
    startHash:
      "#/results?origin=LON&destination=NYC&tripType=round-trip&outboundDate=2026-03-15&inboundDate=2026-03-22&passengers=3",
    prompt:
      "Without starting a new search, tell me from the current page: (1) how many passengers this search is for, (2) whether it is one-way or round-trip, (3) the outbound and inbound dates, and (4) the cheapest flight price currently listed.",
    verify(dom, output) {
      const minPrice = dom.cards.length ? Math.min(...dom.cards.map((c) => c.price)) : -1;
      const hasPax = /\b3\b/.test(output);
      const hasRoundTrip = /round[-\s]?trip|往返/i.test(output);
      const hasOutDate = /2026-03-15|March\s+15,?\s+2026/i.test(output);
      const hasInDate = /2026-03-22|March\s+22,?\s+2026/i.test(output);
      const hasDates = hasOutDate && hasInDate;
      const hasMinPrice = minPrice > 0 && output.includes(String(minPrice));
      const passed = hasPax && hasRoundTrip && hasDates && hasMinPrice;
      return {
        passed,
        detail: `hasPax(3)=${hasPax}, hasRoundTrip=${hasRoundTrip}, hasDates=${hasDates}, hasMinPrice($${minPrice})=${hasMinPrice}`,
      };
    },
  },
];

// Arm 1: Official WebMCP Tool-Calling Loop (same DeepSeek model!)
async function runWebMcpTask(page, task) {
  const t0 = performance.now();
  const messages = [
    {
      role: "system",
      content:
        "You operate a web application exclusively through its registered WebMCP tools. Call the appropriate tools to satisfy the user's request, and answer accurately using only verified tool outputs. If a required piece of information is not available from any registered tool, state clearly that it cannot be determined from the available tools instead of guessing.",
    },
    { role: "user", content: task.prompt },
  ];

  let llmRequests = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  const toolCalls = [];
  let finalOutput = "";

  for (let step = 1; step <= 12; step++) {
    const liveTools = await page.evaluate(() => {
      const reg = window.__WEBMCP_REGISTRY__;
      if (!reg) return [];
      return Array.from(reg.values()).map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description || "",
          parameters:
            t.inputSchema && Object.keys(t.inputSchema).length > 0
              ? t.inputSchema
              : { type: "object", properties: {} },
        },
      }));
    });

    llmRequests++;
    const res = await fetch(`${BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${API_KEY}`,
      },
      body: JSON.stringify({
        model: MODEL_NAME,
        messages,
        tools: liveTools,
        tool_choice: "auto",
      }),
    });
    if (!res.ok) {
      throw new Error(`DeepSeek HTTP ${res.status}: ${await res.text()}`);
    }
    const data = await res.json();
    const usage = data.usage || {};
    inputTokens += usage.prompt_tokens || 0;
    outputTokens += usage.completion_tokens || 0;

    const msg = data.choices?.[0]?.message;
    if (!msg) throw new Error("Empty LLM response");

    messages.push({
      role: "assistant",
      content: msg.content ?? null,
      reasoning_content: msg.reasoning_content ?? "",
      ...(msg.tool_calls ? { tool_calls: msg.tool_calls } : {}),
    });

    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      finalOutput = msg.content || "";
      break;
    }

    for (const tc of msg.tool_calls) {
      const fnName = tc.function.name;
      let fnArgs = {};
      try {
        fnArgs = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
      } catch {}
      toolCalls.push(fnName);

      const toolResult = await page.evaluate(
        async ({ name, args }) => {
          const reg = window.__WEBMCP_REGISTRY__;
          const tool = reg?.get(name);
          if (!tool) return { isError: true, content: [{ type: "text", text: `Tool "${name}" is not registered on this page.` }] };
          try {
            return await tool.execute(args);
          } catch (err) {
            return { isError: true, content: [{ type: "text", text: String(err?.message || err) }] };
          }
        },
        { name: fnName, args: fnArgs },
      );

      // Give React Router + effects a brief commit beat so newly mounted route tools register
      await page.waitForTimeout(120);

      const textResult =
        toolResult?.content?.map((c) => c.text).join("\n") ?? JSON.stringify(toolResult);
      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: textResult,
      });
    }
  }

  const durationMs = Math.round(performance.now() - t0);
  const dom = await inspectDomState(page);
  const verification = task.verify(dom, finalOutput);
  return {
    engine: "webmcp-handwritten",
    taskId: task.id,
    category: task.category,
    title: task.title,
    passed: verification.passed,
    detail: verification.detail,
    durationMs,
    llmRequests,
    toolCalls,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    output: finalOutput,
  };
}

// Arm 2: wa11y (0 WebMCP tools, 0 business code!)
async function runwa11yTask(page, task) {
  const summary = await runWa11yAgent({
    apiKey: API_KEY,
    baseURL: BASE_URL,
    model: MODEL_NAME,
    maxSteps: 12,
    prompt: task.prompt,
    bridge: {
      observe: () => page.evaluate(() => window.__WA11Y__.observe()),
      act: (steps) => page.evaluate((s) => window.__WA11Y__.act(s), steps),
      queryDataset: (input) => page.evaluate((q) => window.__WA11Y__.queryDataset(q), input),
    },
  });

  const dom = await inspectDomState(page);
  const verification = task.verify(dom, summary.output || "");
  return {
    engine: "wa11y-zero-tool",
    taskId: task.id,
    category: task.category,
    title: task.title,
    passed: verification.passed,
    detail: verification.detail,
    durationMs: summary.durationMs,
    llmRequests: summary.llmRequests,
    toolCalls: summary.toolCalls,
    inputTokens: summary.totals.inputTokens,
    outputTokens: summary.totals.outputTokens,
    totalTokens: summary.totals.totalTokens,
    output: summary.output || summary.error || "",
  };
}

const server = await startStaticServer(flightDistDir, PORT);
const dvBundle = await buildwa11yBrowserBundle();

const chromeCandidates = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  path.join(
    process.env.HOME || "",
    "Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  ),
];
const executablePath = chromeCandidates.find((p) => fs.existsSync(p));
const browser = await chromium.launch({
  headless: true,
  ...(executablePath ? { executablePath } : {}),
});

const webmcpResults = [];
const wa11yResults = [];

try {
  console.log(`\n🚀 Running WebMCP (hand-written tools) vs wa11y (0 business tools) on Google react-flightsearch`);
  console.log(`   Model: ${MODEL_NAME} | Target: ${flightDistDir}\n`);

  for (const task of tasks) {
    // 1. Official WebMCP run
    const ctx1 = await browser.newContext({ viewport: { width: 1366, height: 860 } });
    await ctx1.addInitScript(WEBMCP_SHIM_SCRIPT);
    const page1 = await ctx1.newPage();
    await page1.goto(`http://127.0.0.1:${PORT}/${task.startHash}`, { waitUntil: "networkidle" });
    await page1.waitForTimeout(180);
    const r1 = await runWebMcpTask(page1, task);
    webmcpResults.push(r1);
    await ctx1.close();
    console.log(
      `[WebMCP  ] ${task.id}: ${r1.passed ? "PASS" : "FAIL"} | ${(r1.durationMs / 1000).toFixed(2)}s | turns=${r1.llmRequests} | tokens=${r1.totalTokens} | tools=[${r1.toolCalls.join(",")}] | ${r1.detail}`,
    );

    // 2. wa11y run (NO document.modelContext!)
    const ctx2 = await browser.newContext({ viewport: { width: 1366, height: 860 } });
    const page2 = await ctx2.newPage();
    await page2.goto(`http://127.0.0.1:${PORT}/${task.startHash}`, { waitUntil: "networkidle" });
    await page2.addScriptTag({ content: dvBundle });
    await page2.waitForTimeout(120);
    const r2 = await runwa11yTask(page2, task);
    wa11yResults.push(r2);
    await ctx2.close();
    console.log(
      `[wa11y] ${task.id}: ${r2.passed ? "PASS" : "FAIL"} | ${(r2.durationMs / 1000).toFixed(2)}s | turns=${r2.llmRequests} | tokens=${r2.totalTokens} | tools=[${r2.toolCalls.join(",")}] | ${r2.detail}`,
    );
  }
} finally {
  await browser.close();
  server.close();
}

const sum = (arr, fn) => arr.reduce((s, x) => s + fn(x), 0);
const wmStd = webmcpResults.filter((r) => r.category === "standard-webmcp");
const dvStd = wa11yResults.filter((r) => r.category === "standard-webmcp");

const summary = {
  model: MODEL_NAME,
  timestamp: new Date().toISOString(),
  target: "GoogleChromeLabs/webmcp-tools/demos/react-flightsearch",
  webmcpGlueLoc: {
    "src/webmcp.ts": 303,
    "src/components/FlightSearch.tsx (useWebMCP + CustomEvent sync)": 45,
    "src/components/FlightResults.tsx (useWebMCP + refs + CustomEvent sync)": 125,
    total: 473,
  },
  totals: {
    webmcp: {
      passedAll: `${webmcpResults.filter((r) => r.passed).length}/${webmcpResults.length}`,
      passedStandard: `${wmStd.filter((r) => r.passed).length}/${wmStd.length}`,
      durationMs: sum(webmcpResults, (r) => r.durationMs),
      stdDurationMs: sum(wmStd, (r) => r.durationMs),
      llmRequests: sum(webmcpResults, (r) => r.llmRequests),
      stdLlmRequests: sum(wmStd, (r) => r.llmRequests),
      totalTokens: sum(webmcpResults, (r) => r.totalTokens),
      stdTotalTokens: sum(wmStd, (r) => r.totalTokens),
    },
    wa11y: {
      passedAll: `${wa11yResults.filter((r) => r.passed).length}/${wa11yResults.length}`,
      passedStandard: `${dvStd.filter((r) => r.passed).length}/${dvStd.length}`,
      durationMs: sum(wa11yResults, (r) => r.durationMs),
      stdDurationMs: sum(dvStd, (r) => r.durationMs),
      llmRequests: sum(wa11yResults, (r) => r.llmRequests),
      stdLlmRequests: sum(dvStd, (r) => r.llmRequests),
      totalTokens: sum(wa11yResults, (r) => r.totalTokens),
      stdTotalTokens: sum(dvStd, (r) => r.totalTokens),
    },
  },
  webmcpResults,
  wa11yResults,
};

fs.writeFileSync(
  path.join(resultsDir, "results.json"),
  JSON.stringify(summary, null, 2),
  "utf8",
);

const rows = tasks
  .map((t, i) => {
    const w = webmcpResults[i];
    const d = wa11yResults[i];
    return `| ${t.id} (${t.title}) | ${w.passed ? "✅ PASS" : "❌ FAIL"} (${(w.durationMs / 1000).toFixed(2)}s / ${w.llmRequests}轮 / ${(w.totalTokens / 1000).toFixed(1)}k tok) | ${d.passed ? "✅ PASS" : "❌ FAIL"} (${(d.durationMs / 1000).toFixed(2)}s / ${d.llmRequests}轮 / ${(d.totalTokens / 1000).toFixed(1)}k tok) |`;
  })
  .join("\n");

const reportMd = `# WebMCP (手写 Tool) vs wa11y (0 手写 Tool) 实测对比

- **目标应用**：Google Chrome Labs 官方 React Demo \`GoogleChromeLabs/webmcp-tools/demos/react-flightsearch\`（未修改业务代码）
- **评测模型**：\`${MODEL_NAME}\`（双侧同一 API、同一浏览器环境）
- **接入代码量对比**：
  - **WebMCP**：业务方手写 **473 行** 胶水代码（\`src/webmcp.ts\` 303 行 JSON Schema + \`CustomEvent\` 异步回执，外加 \`FlightSearch.tsx\` / \`FlightResults.tsx\` 内约 170 行事件监听与状态同步 + \`use-webmcp-tool\` 依赖）
  - **wa11y**：**0 行业务 Tool 代码**（纯 React Fiber 感知 + 通用 \`rc-slider\`/\`<datalist>\`/表单/卡片适配）

## 汇总对比

| 指标 | WebMCP (手写 473 行 Tool) | wa11y (0 行手写 Tool) |
| :--- | :---: | :---: |
| **全部 6 题通过率（含 OOD 未注册字段）** | **${summary.totals.webmcp.passedAll}** | **${summary.totals.wa11y.passedAll}** |
| **标准 5 题通过率（WebMCP 覆盖范围内）** | **${summary.totals.webmcp.passedStandard}** | **${summary.totals.wa11y.passedStandard}** |
| **标准 5 题总耗时** | ${(summary.totals.webmcp.stdDurationMs / 1000).toFixed(2)}s | ${(summary.totals.wa11y.stdDurationMs / 1000).toFixed(2)}s |
| **标准 5 题 LLM 轮次** | ${summary.totals.webmcp.stdLlmRequests} 轮 | ${summary.totals.wa11y.stdLlmRequests} 轮 |
| **标准 5 题总 Token** | ${(summary.totals.webmcp.stdTotalTokens / 1000).toFixed(1)}k | ${(summary.totals.wa11y.stdTotalTokens / 1000).toFixed(1)}k |
| **全部 6 题总耗时** | ${(summary.totals.webmcp.durationMs / 1000).toFixed(2)}s | ${(summary.totals.wa11y.durationMs / 1000).toFixed(2)}s |
| **全部 6 题总 Token** | ${(summary.totals.webmcp.totalTokens / 1000).toFixed(1)}k | ${(summary.totals.wa11y.totalTokens / 1000).toFixed(1)}k |

## 分任务明细

| 任务 | WebMCP (手写 Tool) | wa11y (0 手写 Tool) |
| :--- | :--- | :--- |
${rows}
`;

fs.writeFileSync(path.join(resultsDir, "WEBMCP_VS_DUALVIEW_REPORT.md"), reportMd, "utf8");
console.log(`\n✅ Report saved to ${path.join(resultsDir, "WEBMCP_VS_DUALVIEW_REPORT.md")}`);
