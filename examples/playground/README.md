# wa11y Interactive Playground

A standalone React + Rspack example showing `Wa11yPlugin`, `@wa11y/react-runtime`, and `@wa11y/agent` working on a plain React application (`src/CloudConsoleApp.tsx`) with **zero `wa11y` imports and zero hand-written business tools**.

## What it demonstrates

- **Build-time sidecar (`agent-map.json`)**: `Wa11yPlugin` instruments only `src/CloudConsoleApp.tsx` and emits `dist/agent-map.json` (including static `disabledRules` such as `!confirmed || !serviceName.trim()`).
- **Zero-API-key offline runtime demos**:
  - `page_observe()` — live React Fiber × DOM `PageIR` and token estimate.
  - `page_act()` batch — fills an 8-field release form, checks confirmation, and submits in one call.
  - **Fail-closed danger guard** — blocks clicks on `data-danger="true"` unless explicitly allowed.
  - **Query / filter** — filters degraded rows and returns the updated structured state.
- **Optional BYOK agent loop**: supply any OpenAI-compatible API key (stored only in `sessionStorage`) to drive the console with natural language via `@wa11y/agent`.

## Run locally

From the repository root:

```bash
npm ci
npm run build
npm run demo:playground
```

Then open `http://127.0.0.1:4173`.
