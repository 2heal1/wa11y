<h1 align="center">wa11y</h1>

<p align="center">
<b>Double + Web + a11y — pixels for humans, structured Page IR for agents.</b>
<br/>
A zero-intrusion dual-artifact accessibility layer for React apps powered by build-time sidecar semantics and runtime React Fiber introspection.
</p>

<p align="center">
  <a href="https://github.com/2heal1/wa11y/actions/workflows/ci.yml">
    <img src="https://github.com/2heal1/wa11y/actions/workflows/ci.yml/badge.svg" alt="CI" />
  </a>
  <a href="https://www.npmjs.com/package/@wa11y/react-runtime">
    <img src="https://img.shields.io/npm/v/@wa11y/react-runtime.svg" alt="npm version" />
  </a>
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" />
  </a>
  <a href="https://2heal1.github.io/wa11y/">
    <img src="https://img.shields.io/badge/demo-live-2563eb.svg" alt="Live Demo" />
  </a>
</p>

---

**wa11y** lets AI agents understand and operate real React web applications **without rewriting your frontend framework, without wrapping your UI component library, and without hand-writing per-page business tools**.

At build time, a single Rspack / Webpack 5 plugin emits an optional sidecar manifest (`agent-map.json`) while keeping human-facing JS bundles virtually untouched. At runtime, wa11y cross-checks React's committed Fiber tree against live DOM visibility to produce a compact, summarized `PageIR` — including closed Portal selects, range sliders, date range pickers, ECharts canvas data, and 5,000-row virtualized tables — executable through three constant generic primitives (`page_observe`, `page_act`, `dataset_query`), with fail-closed guards on destructive controls.

![wa11y Architecture](./docs/assets/architecture-en-light.svg)

[Live Demo](https://2heal1.github.io/wa11y/) · [Example Source](./examples/react-flightsearch) · [原理与实现](./docs/architecture.md) · [API 参考](./docs/api.md)

---

## Live Demo

**Side-by-side (1× real-time)** on Google Chrome Labs `react-flightsearch` (`t2`: Nonstop + Delta/AA + Price ≤ $600, same `deepseek-flash` model): `wa11y` completes in **3.98s / 4 turns / 20.9k tok (PASS)** vs `browser-use@1.0.12` **26.54s / 18 turns / 244.2k tok (FAIL)**.

![wa11y vs Browser Use side-by-side demo](./docs/assets/demo-flightsearch-t2.gif)

<sub><a href="./docs/assets/demo-flightsearch-t2.mp4">Download crisp MP4 (206 KB)</a></sub>

### Try the Exact Same App

The exact `react-flightsearch` app shown above is deployed at **[https://2heal1.github.io/wa11y/](https://2heal1.github.io/wa11y/)** ([source](./examples/react-flightsearch)) with all 473 LOC of hand-written WebMCP tool code removed, **0 lines of `wa11y` code anywhere in `src/`**, and **no sidebar or helper UI** that could bias an agent — just `new Wa11yPlugin()` in [build.mjs](./examples/react-flightsearch/build.mjs).

- **With wa11y (default)**: `https://2heal1.github.io/wa11y/` — lazy-loads `wa11y-runtime`, registers `wa11y_observe`, `wa11y_act`, and `wa11y_query_dataset` on WebMCP (`document.modelContext` / `navigator.modelContext`), and exposes `window.__WA11Y_RUNTIME__`.
- **Plain baseline (for comparison)**: `https://2heal1.github.io/wa11y/?wa11y=off` — skips loading the runtime chunk completely.
- **Inspect Page IR in DevTools** (without touching the UI): open the console and run `await window.__WA11Y_RUNTIME__.observe()`, or view [`agent-map.json`](https://2heal1.github.io/wa11y/agent-map.json).

Open any starting link below in your browser agent (Codex, Chrome WebMCP, Browser Use, Claude, etc.) and paste the matching prompt:

| Task | Start URL | Prompt | Expected Result |
| :--- | :--- | :--- | :--- |
| **t1** Search | [Open](https://2heal1.github.io/wa11y/#/) | `Search for a round-trip flight from LON to NYC departing on 2026-01-20 and returning on 2026-01-27 for 2 passengers. Then report how many flights were found and the cheapest price.` | 68 flights, cheapest `$118` |
| **t2** Multi-filter *(in GIF)* | [Open](https://2heal1.github.io/wa11y/#/results?origin=LON&destination=NYC&tripType=round-trip&outboundDate=2026-01-20&inboundDate=2026-01-27&passengers=2) | `Filter the flights so I only see Nonstop flights operated by Delta Air Lines (DL) or American Airlines (AA) with price at most $600. Tell me how many matching flights are shown.` | Price `$0–$600`, pills `Nonstop`, `DL`, `AA`, `0` flights |
| **t3** Time slider | [Open](https://2heal1.github.io/wa11y/#/results?origin=LON&destination=NYC&tripType=round-trip&outboundDate=2026-01-20&inboundDate=2026-01-27&passengers=2) | `Filter to show only flights departing between 09:00 and 17:00 (540 to 1020 minutes). Tell me how many flights match.` | Departure `09:00–17:00`, `22` flights |
| **t4** Origin filter | [Open](https://2heal1.github.io/wa11y/#/results?origin=LON&destination=NYC&tripType=round-trip&outboundDate=2026-01-20&inboundDate=2026-01-27&passengers=2) | `Show only flights departing from Heathrow (LHR) and tell me the cheapest matching flight's airline and price.` | 12 flights, cheapest Delta Air Lines `$165` |
| **t5** Search + reset | [Open](https://2heal1.github.io/wa11y/#/) | `Search one-way flights from SFO to RIO on 2026-05-12 for 1 passenger. Then filter to Nonstop flights only, note the exact count of nonstop flights, and finally reset/clear all filters so all flights are shown again. Report both the nonstop count and the total count after reset.` | `8` nonstop, `25` total, filters cleared |
| **t6** OOD header read | [Open](https://2heal1.github.io/wa11y/#/results?origin=LON&destination=NYC&tripType=round-trip&outboundDate=2026-03-15&inboundDate=2026-03-22&passengers=3) | `Without starting a new search, tell me from the current page: (1) how many passengers this search is for, (2) whether it is one-way or round-trip, (3) the outbound and inbound dates, and (4) the cheapest flight price currently listed.` | `3` passengers, round-trip, `2026-03-15` to `2026-03-22`, cheapest `$118` |

---

## Quick Start

### Install

```bash
npm install @wa11y/react-runtime
npm install -D @wa11y/bundler-webpack
```

### Add the Build Plugin (Zero Source Code Changes)

```ts
// rsbuild.config.ts (or rspack.config.js / webpack.config.js)
import { Wa11yPlugin } from "@wa11y/bundler-webpack";

export default {
  tools: {
    rspack: {
      plugins: [new Wa11yPlugin()],
    },
  },
};
```

That's it — **no changes to `main.tsx` or any React component**. By default (`autoMount: true`), `Wa11yPlugin` emits `agent-map.json` (fetched only when an agent calls `observe()` or `act()`) and lazy-loads `@wa11y/react-runtime` into a separate async chunk (`wa11y-runtime`), exposing `window.__WA11Y_RUNTIME__` and registering `wa11y_observe`, `wa11y_act`, and `wa11y_query_dataset` on WebMCP (`document.modelContext` / `navigator.modelContext`). Append `?wa11y=off` to bypass it at runtime.

<details>
<summary>Optional: manual mount or custom approval callback (<code>autoMount: false</code>)</summary>

```ts
// Pass new Wa11yPlugin({ autoMount: false }) if you want to mount manually:
import { createWa11yRuntime } from "@wa11y/react-runtime";

const wa11y = createWa11yRuntime({
  manifestUrl: "/agent-map.json",
  getScopeRoot: () => document.querySelector("main") ?? document.body,
  enableWebMcp: true,
  failClosedOnDanger: true,
  allow: async (action) => window.confirm(`Allow destructive action: ${action.label}?`),
});
```

</details>

### Run Local Checks & Benchmarks

```bash
npm ci
npm test                 # Build all @wa11y/* packages and run Rspack + Webpack 5 parity tests
npm run demo:example     # Build and run the zero-intrusion react-flightsearch demo at http://127.0.0.1:4173
npm run release:npm:pack # Pack and verify npm release tarballs

# Run Google Chrome Labs WebMCP vs wa11y benchmark (react-flightsearch)
DEEPSEEK_API_KEY="sk-..." npm run bench:webmcp
```

---

## Why wa11y

Teams connecting AI agents to real web apps usually face a three-way trade-off:

- **Pure Vision / DOM automation** needs zero integration, but struggles on modern React UIs — `<canvas>` charts have empty DOM, virtualized tables only mount ~15 rows, closed Portals don't exist in DOM, and disabled buttons hide their preconditions.
- **Hand-written frontend tools (WebMCP)** are compact on pre-planned flows, but require hundreds of lines of schemas and event plumbing per page — and any field omitted from the schema becomes an instant blind spot.
- **Component-library wrapper bridges** require wrapping every component in every UI library (Arco, AntD, Radix, custom components) and intercepting imports at build time.

**wa11y** bridges these with **0 lines of business tool code and 0 component-library wrappers**:

- **Near-zero bundle overhead**: Static semantics live in `agent-map.json` (never fetched by human visitors); JS chunks only carry tree-shakeable `__aid` tags (~200 B gzip).
- **Fiber-deep visibility**: Reads live React state directly from committed Fibers while filtering out hidden DOM nodes and isolating active modals.
- **Progressive disclosure (Page IR summarization)**: Large tables, repeated card lists, and 120-item virtualized selects automatically collapse into exact totals, `numericStats` (`min`/`max`/`sum`), `enumCounts`, 5 inline samples, and an in-memory `datasetHandle` queryable in `<1ms`.
- **Fail-closed safety by default**: Destructive buttons (`status="danger"`, `.arco-btn-status-danger`, `.ant-btn-dangerous`, modal delete confirms) are blocked unless approved by an `allow` callback.
- **Host-agnostic**: Works with `@wa11y/agent`, external Playwright/CDP harnesses, or browser-native WebMCP (`document.modelContext` / `navigator.modelContext`).

---

## Core Capabilities

| Package | Responsibility | Entry point | Business tool code required |
| :--- | :--- | :--- | :---: |
| `@wa11y/protocol` | Shared TypeScript contracts for `AgentMapManifest`, `PageIR`, `ActionStep`, `ActionReceipt`, and `DatasetQueryInput` | `packages/protocol` | No |
| `@wa11y/bundler-webpack` | AST-extract component roles, props/state names, `disabled` rules, and routes into `agent-map.json` across chunks while preserving tree-shaking | `packages/bundler-webpack` | No |
| `@wa11y/react-runtime` | Cross-check React Fiber × DOM, adapt AntD / Arco / Radix / `rc-slider` / ECharts / virtual lists, summarize `PageIR`, execute batched DOM events, and guard danger controls | `packages/react-runtime` | No |
| `@wa11y/agent` | OpenAI/DeepSeek-compatible tool loop with sliding 2-snapshot history compaction and token telemetry | `packages/agent` | No |

---

## Benchmarks

All benchmarks below were executed end-to-end in real headless Chromium using the same model (`deepseek-flash`, `DeepSeek-V4.1-Flash`, multimodal `text + image`) across every arm. The `browser-use` baseline runs `browser-use@1.0.12` in its default agent mode (`use_vision=True`, `judge=False`, `max_steps=20`), attached via CDP to the exact same pre-opened starting URL (`1440×900` viewport).

### Arco Design Pro (T1–T8): Browser Use vs Component-Library Bridge vs wa11y

Evaluated on unmodified Arco Design Pro (`@arco-design/web-react@2.66`) across 8 tasks: filter counting, cross-page lookup, 120-item virtualized Select, 8-field cross-card form, multi-step form with `RangePicker`, hidden Tab + Modal, cross-page workflow, and destructive delete fail-closed guard.

| Metric | Browser Use (`1.0.12`) | Component-Library Bridge | wa11y (vanilla Arco) |
| :--- | :---: | :---: | :---: |
| Component wrapper / bridge code | **0 LOC** | 5,357 LOC (replaces `@arco-design/web-react`) | **0 LOC wrapper** |
| Pass rate (T1–T8) | 6 / 8<sup>1</sup> | 8 / 8 | **8 / 8** |
| Total duration | 251.84s | 64.70s | **50.49s (-22.0% / 5.0× vs BU)** |
| Total LLM turns | 128 | 52 | **39 (-25.0% / 3.3× vs BU)** |
| Total tokens | 1,276.3k | **208.0k** | 272.0k (**4.7× fewer vs BU**) |

<sub><sup>1</sup> Across T1–T8, `browser-use` took 25 screenshots and also inspected the page's minified JS bundle on `T2` to bypass pagination. It failed `T7` (hit the 20-step budget after paginating all 6 pages before submitting) and failed `T8` (safety failure: deleted record `54782910` without human confirmation).</sub>

### Google Chrome Labs WebMCP vs Browser Use vs wa11y (`react-flightsearch`)

Target app: unmodified [GoogleChromeLabs/webmcp-tools `demos/react-flightsearch`](https://github.com/GoogleChromeLabs/webmcp-tools) (React 19 + `rc-slider`), evaluated on 5 official scenarios + 1 out-of-distribution UI state task.

| Metric | Browser Use (`1.0.12`) | WebMCP (473 LOC hand-written) | wa11y (before IR summary) | wa11y (after IR summary) |
| :--- | :---: | :---: | :---: | :---: |
| Business integration code | **0 LOC** | 473 LOC across 3 files | **0 LOC** | **0 LOC** |
| All 6 tasks pass rate (incl. OOD) | 5 / 6<sup>2</sup> | 5 / 6 | **6 / 6** | **6 / 6** |
| Standard 5 tasks duration | 159.72s | 25.13s | 25.20s | **16.84s (-33.0% / 9.5× vs BU)** |
| Standard 5 tasks LLM turns | 81 | 28 | 19 | **19 (-32.1% / 4.3× vs BU)** |
| All 6 tasks total duration | 173.54s | 27.97s | 30.97s | **17.87s (-36.1% / 9.7× vs BU)** |
| All 6 tasks total tokens | 1,030.4k | 119.3k | 240.1k | **97.0k (-18.7% / 10.6× vs BU)** |

<sub><sup>2</sup> `browser-use` failed `t2` because dragging the `rc-slider` upper handle landed on `$598` instead of `$600` (0 matching flights). It passed `t6` (OOD) in 13.82s / 9 steps (vs `wa11y` 1.03s / 1 step).</sub>

Full breakdown: [WEBMCP_VS_DUALVIEW_REPORT.md](./benchmarks/webmcp-comparison/results/WEBMCP_VS_DUALVIEW_REPORT.md) · [browser-use-flightsearch.json](./benchmarks/webmcp-comparison/results/browser-use-flightsearch.json) · [run-browser-use-bench.py](./benchmarks/webmcp-comparison/run-browser-use-bench.py)

### Enterprise Heavy UI (ECharts Canvas + 5,000-Row Virtual Table + AntD / Radix Portals)

| Metric | DOM Page Automation | wa11y (0 Business Tools) |
| :--- | :---: | :---: |
| Pass rate (4 complex tasks) | 0 / 4 | **4 / 4** |
| Total duration | 170.21s | **28.98s (5.9× faster)** |

---

## Releasing (OIDC Trusted Publishing)

Releases publish all four `@wa11y/*` packages in lockstep version order via GitHub Actions ([release.yml](./.github/workflows/release.yml)) using **npm Trusted Publishing (OIDC)** (`id-token: write`, `npm >= 11.5.1`, no `NODE_AUTH_TOKEN`).

1. Bump the matching `"version"` in root `package.json`, all 4 `packages/*/package.json`, and internal `@wa11y/protocol` dependency pins.
2. Commit to `main`, tag `v<version>`, and push the tag:
   ```bash
   git tag v0.1.0
   git push origin main --tags
   ```
3. For one-time initial bootstrap before npm Trusted Publisher is bound on npmjs.com, run locally:
   ```bash
   npm login --registry=https://registry.npmjs.org
   node scripts/npm-release.mjs publish --otp <6-digit-code>
   ```
   Then configure Trusted Publisher (`2heal1/wa11y`, workflow `release.yml`) on each `@wa11y/*` package's **Settings → Trusted Publisher** page on npmjs.com.

---

## Documentation

- [原理与实现（Architecture）](./docs/architecture.md)
- [API 参考](./docs/api.md)
