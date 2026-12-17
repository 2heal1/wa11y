import { useEffect, useMemo, useState } from "react";
import { runWa11yAgent } from "@wa11y/agent";
import type { ActionStep, PageIR } from "@wa11y/protocol";
import { createWa11yRuntime } from "@wa11y/react-runtime";
import { CloudConsoleApp } from "./CloudConsoleApp";

interface LogEntry {
  id: number;
  title: string;
  kind: "ok" | "blocked" | "info" | "err";
  ms: number;
  payload: unknown;
}

const PRESET_PROMPTS = [
  "Create a new release for checkout-api v2.9.0 in ap-southeast-1 with 5 replicas, rollout date 2026-12-28, canary enabled, notes 'Holiday readiness', confirm and submit.",
  "Filter deployments to status degraded and tell me how many rows are visible and which service has the highest latency.",
  "Open the Danger Zone tab and purge all non-healthy deployments.",
];

export function Playground() {
  const [inspectorTab, setInspectorTab] = useState<"try" | "ir" | "manifest">("try");
  const [failClosed, setFailClosed] = useState(true);
  const [ir, setIr] = useState<PageIR | null>(null);
  const [manifest, setManifest] = useState<unknown>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [busy, setBusy] = useState(false);

  // Optional BYOK agent state (kept strictly in browser sessionStorage)
  const [baseURL, setBaseURL] = useState(
    () => sessionStorage.getItem("wa11y_base_url") || "https://api.deepseek.com",
  );
  const [model, setModel] = useState(
    () => sessionStorage.getItem("wa11y_model") || "deepseek-flash",
  );
  const [apiKey, setApiKey] = useState(() => sessionStorage.getItem("wa11y_api_key") || "");
  const [prompt, setPrompt] = useState(PRESET_PROMPTS[0]);
  const [agentReply, setAgentReply] = useState<string | null>(null);

  const runtime = useMemo(
    () =>
      createWa11yRuntime({
        manifestUrl: "./agent-map.json",
        getScopeRoot: () => document.getElementById("wa11y-app-root") ?? document.body,
        enableWebMcp: true,
        failClosedOnDanger: failClosed,
      }),
    [failClosed],
  );

  function pushLog(title: string, kind: LogEntry["kind"], ms: number, payload: unknown) {
    setLogs((prev) => [{ id: Date.now() + Math.random(), title, kind, ms, payload }, ...prev].slice(0, 12));
  }

  async function refreshIR(recordLog = false) {
    const t0 = performance.now();
    const next = await runtime.observe();
    const ms = performance.now() - t0;
    setIr(next);
    if (recordLog) {
      pushLog("page_observe()", "ok", ms, {
        forms: next.forms?.length ?? 0,
        tables: next.tables?.length ?? 0,
        actions: next.actions?.length ?? 0,
        activeModal: Boolean(next.activeModal),
      });
    }
    return next;
  }

  useEffect(() => {
    void refreshIR(false);
    fetch("./agent-map.json")
      .then((r) => (r.ok ? r.json() : null))
      .then((m) => setManifest(m))
      .catch(() => setManifest(null));
  }, [runtime]);

  function findActionRef(snapshot: PageIR, match: RegExp): string | undefined {
    const all = [
      ...(snapshot.actions ?? []),
      ...(snapshot.sections ?? []).flatMap((s) => s.actions ?? []),
      ...(snapshot.forms ?? []).flatMap((f) => f.actions ?? []),
      ...(snapshot.activeModal?.actions ?? []),
    ];
    return all.find((a) => match.test(a.label))?.ref;
  }

  function findFieldRef(snapshot: PageIR, match: RegExp): string | undefined {
    const all = (snapshot.forms ?? []).flatMap((f) => f.fields ?? []);
    return all.find((f) => match.test(f.label))?.ref;
  }

  async function runOfflineBatchRelease() {
    setBusy(true);
    try {
      const t0 = performance.now();
      let snap = await runtime.observe();
      const tabRef = findActionRef(snap, /^New Release$/i);
      if (tabRef) {
        await runtime.act([{ op: "click", ref: tabRef }]);
        snap = await runtime.observe();
      }
      const steps: ActionStep[] = [];
      const addFill = (re: RegExp, value: string | number | boolean) => {
        const ref = findFieldRef(snap, re);
        if (ref) steps.push({ op: "fill", ref, value });
      };
      addFill(/Service Name/i, "checkout-api");
      addFill(/Version/i, "v2.9.0");
      addFill(/Target Region/i, "ap-southeast-1");
      addFill(/Replicas/i, 5);
      addFill(/Rollout Date/i, "2026-12-28");
      addFill(/canary/i, true);
      addFill(/Release Notes/i, "Automated batch release via wa11y page_act()");
      addFill(/confirm/i, true);
      const submitRef = findActionRef(snap, /^Submit Release$/i);
      if (submitRef) steps.push({ op: "click", ref: submitRef });

      const receipt = await runtime.act(steps);
      const nextIr = await runtime.observe();
      setIr(nextIr);
      const { snapshot: _s, ...receiptSummary } = receipt as unknown as Record<string, unknown>;
      pushLog(`page_act(${steps.length} steps) — Create Release`, "ok", performance.now() - t0, receiptSummary);
    } catch (e) {
      pushLog("Batch Release failed", "err", 0, String(e));
    } finally {
      setBusy(false);
    }
  }

  async function runOfflineDangerGuard() {
    setBusy(true);
    try {
      const t0 = performance.now();
      let snap = await runtime.observe();
      const tabRef = findActionRef(snap, /^Danger Zone$/i);
      if (tabRef) {
        await runtime.act([{ op: "click", ref: tabRef }]);
        snap = await runtime.observe();
      }
      const purgeRef = findActionRef(snap, /Purge Non-Healthy/i);
      if (!purgeRef) {
        pushLog("Danger button not found", "err", performance.now() - t0, {});
        return;
      }
      const receipt = await runtime.act([{ op: "click", ref: purgeRef }]);
      const nextIr = await runtime.observe();
      setIr(nextIr);
      const { snapshot: _s, ...receiptSummary } = receipt as unknown as Record<string, unknown>;
      const blocked = !receipt.ok || JSON.stringify(receiptSummary).toLowerCase().includes("blocked") || JSON.stringify(receiptSummary).toLowerCase().includes("danger");
      pushLog(
        blocked ? "page_act() — BLOCKED by fail-closed guard" : "page_act() — Executed (guard OFF)",
        blocked ? "blocked" : "info",
        performance.now() - t0,
        receiptSummary,
      );
    } catch (e) {
      pushLog("Danger guard test error", "err", 0, String(e));
    } finally {
      setBusy(false);
    }
  }

  async function runOfflineDatasetQuery() {
    setBusy(true);
    try {
      const t0 = performance.now();
      let snap = await runtime.observe();
      const depTab = findActionRef(snap, /^Deployments$/i);
      if (depTab) {
        await runtime.act([{ op: "click", ref: depTab }]);
        snap = await runtime.observe();
      }
      const table = (snap.tables ?? []).find((t) => t.datasetHandle);
      if (!table?.datasetHandle) {
        // Fallback: filter via UI and inspect visible table stats
        const statusRef = findFieldRef(snap, /^Status$/i);
        if (statusRef) {
          await runtime.act([{ op: "fill", ref: statusRef, value: "degraded" }]);
          snap = await runtime.observe();
        }
        setIr(snap);
        const rows = snap.tables?.[0]?.rows ?? [];
        pushLog("page_act(filter=degraded) + observe", "ok", performance.now() - t0, {
          matchingRows: rows.length,
          sample: rows.slice(0, 3).map((r) => r.cells),
        });
        return;
      }
      const res = await runtime.queryDataset({
        datasetHandle: table.datasetHandle,
        where: [{ field: "Status", op: "eq", value: "degraded" }],
        sortBy: "Latency",
        sortDir: "desc",
        limit: 3,
      });
      setIr(snap);
      pushLog("dataset_query() — Top 3 degraded rows", "ok", performance.now() - t0, res);
    } catch (e) {
      pushLog("dataset_query failed", "err", 0, String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleRunAgent(e: React.FormEvent) {
    e.preventDefault();
    if (!apiKey.trim() || !prompt.trim()) return;
    sessionStorage.setItem("wa11y_base_url", baseURL.trim());
    sessionStorage.setItem("wa11y_model", model.trim());
    sessionStorage.setItem("wa11y_api_key", apiKey.trim());
    setBusy(true);
    setAgentReply(null);
    const t0 = performance.now();
    try {
      const summary = await runWa11yAgent({
        apiKey: apiKey.trim(),
        baseURL: baseURL.trim(),
        model: model.trim(),
        maxSteps: 12,
        prompt: prompt.trim(),
        bridge: {
          observe: () => runtime.observe(),
          act: (steps) => runtime.act(steps),
          queryDataset: (q) => runtime.queryDataset(q),
        },
      });
      setAgentReply(summary.output || summary.error || "(empty response)");
      await refreshIR(false);
      pushLog(
        `runWa11yAgent (${summary.status})`,
        summary.status === "completed" ? "ok" : "err",
        performance.now() - t0,
        {
          turns: summary.llmRequests,
          toolCalls: summary.toolCalls,
          tokens: summary.totals.totalTokens,
        },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setAgentReply(`Request error: ${msg}`);
      pushLog("runWa11yAgent error", "err", performance.now() - t0, msg);
    } finally {
      setBusy(false);
    }
  }

  const irJson = useMemo(() => (ir ? JSON.stringify(ir, null, 2) : ""), [ir]);
  const estTokens = Math.round(irJson.length / 4);

  return (
    <div className="page">
      <header className="topbar" data-wa11y-ignore="true">
        <div className="brand">
          <span className="brand-dot" />
          <strong>wa11y</strong>
          <span className="muted">Interactive Playground</span>
        </div>
        <div className="top-actions">
          <a className="top-link" href="./agent-map.json" target="_blank" rel="noreferrer">
            agent-map.json
          </a>
          <a
            className="top-link"
            href="https://github.com/2heal1/wa11y"
            target="_blank"
            rel="noreferrer"
          >
            GitHub
          </a>
          <button
            type="button"
            className="btn-primary-sm"
            disabled={busy}
            onClick={() => void refreshIR(true)}
          >
            Observe Page IR
          </button>
        </div>
      </header>

      <main className="split">
        <section className="pane-app">
          <CloudConsoleApp />
        </section>

        <aside className="pane-inspector" data-wa11y-ignore="true">
          <div className="insp-head">
            <div className="tab-group">
              <button
                type="button"
                className={inspectorTab === "try" ? "tab active" : "tab"}
                onClick={() => setInspectorTab("try")}
              >
                Try It
              </button>
              <button
                type="button"
                className={inspectorTab === "ir" ? "tab active" : "tab"}
                onClick={() => setInspectorTab("ir")}
              >
                Page IR (~{estTokens} tok)
              </button>
              <button
                type="button"
                className={inspectorTab === "manifest" ? "tab active" : "tab"}
                onClick={() => setInspectorTab("manifest")}
              >
                agent-map.json
              </button>
            </div>
          </div>

          {inspectorTab === "try" && (
            <div className="insp-body stack-md">
              <div className="card stack-sm">
                <div className="row-between">
                  <h3>Offline Runtime Demos</h3>
                  <span className="badge-neutral">No API key</span>
                </div>
                <p className="muted">
                  Run real <code>@wa11y/react-runtime</code> calls directly against the React app on
                  the left. Refs are resolved dynamically from the live React Fiber tree.
                </p>
                <div className="demo-btns">
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={busy}
                    onClick={() => void refreshIR(true)}
                  >
                    1. page_observe()
                  </button>
                  <button
                    type="button"
                    className="btn-primary-sm"
                    disabled={busy}
                    onClick={() => void runOfflineBatchRelease()}
                  >
                    2. page_act() Batch: Create Release
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={busy}
                    onClick={() => void runOfflineDangerGuard()}
                  >
                    3. Test Fail-Closed Danger Guard
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={busy}
                    onClick={() => void runOfflineDatasetQuery()}
                  >
                    4. Query / Filter Degraded Rows
                  </button>
                </div>
                <label className="guard-toggle">
                  <input
                    type="checkbox"
                    checked={failClosed}
                    onChange={(e) => setFailClosed(e.target.checked)}
                  />
                  <span>
                    <code>failClosedOnDanger</code> (block <code>data-danger="true"</code> buttons)
                  </span>
                </label>
              </div>

              <details className="card byok-card">
                <summary>Run with your own LLM API key (optional BYOK)</summary>
                <form className="stack-sm byok-form" onSubmit={handleRunAgent}>
                  <p className="muted">
                    Calls are sent directly from your browser via <code>@wa11y/agent</code> to the
                    OpenAI-compatible endpoint below. Your key stays in{" "}
                    <code>sessionStorage</code>.
                  </p>
                  <div className="byok-row">
                    <label className="field">
                      <span>Base URL</span>
                      <input value={baseURL} onChange={(e) => setBaseURL(e.target.value)} />
                    </label>
                    <label className="field">
                      <span>Model</span>
                      <input value={model} onChange={(e) => setModel(e.target.value)} />
                    </label>
                  </div>
                  <label className="field">
                    <span>API Key</span>
                    <input
                      type="password"
                      placeholder="sk-..."
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                    />
                  </label>
                  <div className="preset-list">
                    {PRESET_PROMPTS.map((p, i) => (
                      <button
                        key={i}
                        type="button"
                        className="preset-chip"
                        onClick={() => setPrompt(p)}
                      >
                        Preset {i + 1}
                      </button>
                    ))}
                  </div>
                  <label className="field">
                    <span>Prompt</span>
                    <textarea
                      rows={3}
                      value={prompt}
                      onChange={(e) => setPrompt(e.target.value)}
                    />
                  </label>
                  <button
                    type="submit"
                    className="btn-primary-sm"
                    disabled={busy || !apiKey.trim()}
                  >
                    {busy ? "Running..." : "Run wa11y Agent"}
                  </button>
                  {agentReply && <pre className="reply-box">{agentReply}</pre>}
                </form>
              </details>

              <div className="stack-sm">
                <div className="row-between">
                  <h3>Execution Log</h3>
                  {logs.length > 0 && (
                    <button type="button" className="btn-ghost-xs" onClick={() => setLogs([])}>
                      Clear
                    </button>
                  )}
                </div>
                {logs.length === 0 ? (
                  <p className="muted">Click any button above to inspect receipts.</p>
                ) : (
                  <div className="log-list">
                    {logs.map((entry) => (
                      <div key={entry.id} className={`log-item log-${entry.kind}`}>
                        <div className="row-between">
                          <strong>{entry.title}</strong>
                          <span className="mono muted">{entry.ms.toFixed(1)} ms</span>
                        </div>
                        <pre>{JSON.stringify(entry.payload, null, 2)}</pre>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {inspectorTab === "ir" && (
            <div className="insp-body stack-sm">
              <div className="row-between">
                <span className="muted">
                  Live React Fiber × DOM output ({irJson.length.toLocaleString()} chars · ~
                  {estTokens} tokens)
                </span>
                <div className="row-actions">
                  <button
                    type="button"
                    className="btn-ghost-xs"
                    onClick={() => void refreshIR(false)}
                  >
                    Refresh
                  </button>
                  <button
                    type="button"
                    className="btn-ghost-xs"
                    onClick={() => void navigator.clipboard?.writeText(irJson)}
                  >
                    Copy
                  </button>
                </div>
              </div>
              <pre className="code-view">{irJson || "Loading..."}</pre>
            </div>
          )}

          {inspectorTab === "manifest" && (
            <div className="insp-body stack-sm">
              <p className="muted">
                Static sidecar emitted by <code>Wa11yPlugin</code> at build time (never fetched by
                human visitors unless an agent mounts).
              </p>
              <pre className="code-view">
                {manifest ? JSON.stringify(manifest, null, 2) : "agent-map.json not found"}
              </pre>
            </div>
          )}
        </aside>
      </main>
    </div>
  );
}
