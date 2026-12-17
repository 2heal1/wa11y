# react-flightsearch (Zero-Intrusion wa11y Example)

Adapted from [GoogleChromeLabs/webmcp-tools `demos/react-flightsearch`](https://github.com/GoogleChromeLabs/webmcp-tools/tree/main/demos/react-flightsearch) (Apache-2.0, see [LICENSE](./LICENSE)).

## What changed vs upstream

- **Removed** `use-webmcp-tool`, `src/webmcp.ts`, and all `CustomEvent` tool plumbing (473 LOC removed).
- **Added** a single line in [build.mjs](./build.mjs): `new Wa11yPlugin()`.
- **0 lines of `wa11y` code anywhere in `src/`** — no `createWa11yRuntime()` call in `main.tsx`, no sidebar, no demo buttons, no helper overlays.

At build time, `Wa11yPlugin` emits `dist/agent-map.json` and lazy-mounts `@wa11y/react-runtime` into a separate async chunk (`wa11y-runtime`), exposing `window.__WA11Y_RUNTIME__` and registering `wa11y_observe`, `wa11y_act`, and `wa11y_query_dataset` when WebMCP (`document.modelContext` / `navigator.modelContext`) is present. Append `?wa11y=off` to skip loading the runtime for a plain baseline.

## Run locally

```bash
npm ci
npm run build
npm run demo:example
```

Then open `http://127.0.0.1:4173`.
