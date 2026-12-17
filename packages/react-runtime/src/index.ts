import type {
  ActionReceipt,
  ActionStep,
  AgentMapManifest,
  DatasetQueryInput,
  PageIR,
} from "@wa11y/protocol";
import { InMemoryDatasetStore, type DatasetQueryResult } from "./dataset-query.js";
import {
  executeActionSteps,
  revealVirtualRowInDom,
  type Wa11yAllowCallback,
} from "./executor.js";
import { collectPageIR, SnapshotRefRegistry } from "./page-ir.js";

export interface Wa11yRuntimeOptions {
  /** URL or preloaded object for the build-time sidecar manifest. Default: "/agent-map.json" */
  manifestUrl?: string;
  manifest?: AgentMapManifest | null;
  /** Optional business DOM root container. Defaults to document.body */
  getScopeRoot?: () => Element;
  /** Auto-register tools into navigator.modelContext (WebMCP) if available */
  enableWebMcp?: boolean;
  /** Optional approval callback invoked before clicking destructive (danger) controls */
  allow?: Wa11yAllowCallback;
  /** When true (default) and no `allow` callback is provided, destructive controls are blocked (fail-closed) */
  failClosedOnDanger?: boolean;
}

export interface Wa11yRuntime {
  loadManifest(): Promise<AgentMapManifest | null>;
  observe(): Promise<PageIR>;
  act(steps: ActionStep[]): Promise<ActionReceipt>;
  queryDataset(input: DatasetQueryInput): Promise<DatasetQueryResult>;
}

export function createWa11yRuntime(options: Wa11yRuntimeOptions = {}): Wa11yRuntime {
  const registry = new SnapshotRefRegistry();
  const datasets = new InMemoryDatasetStore();
  let manifest: AgentMapManifest | null | undefined = options.manifest;
  let manifestPromise: Promise<AgentMapManifest | null> | null = null;

  async function loadManifest(): Promise<AgentMapManifest | null> {
    if (manifest !== undefined) return manifest;
    if (!manifestPromise) {
      const url = options.manifestUrl ?? "/agent-map.json";
      manifestPromise = fetch(url)
        .then(async (res) => {
          if (!res.ok) return null;
          return (await res.json()) as AgentMapManifest;
        })
        .catch(() => null)
        .then((loaded) => {
          manifest = loaded;
          return loaded;
        });
    }
    return manifestPromise;
  }

  function resolveScope(): Element {
    return options.getScopeRoot?.() ?? document.body;
  }

  async function observe(): Promise<PageIR> {
    const loadedManifest = await loadManifest();
    return collectPageIR({
      manifest: loadedManifest,
      registry,
      datasets,
      scopeRoot: resolveScope(),
    });
  }

  async function act(steps: ActionStep[]): Promise<ActionReceipt> {
    const loadedManifest = await loadManifest();
    if (registry.snapshotVersion === 0) {
      collectPageIR({
        manifest: loadedManifest,
        registry,
        datasets,
        scopeRoot: resolveScope(),
      });
    }
    return executeActionSteps({
      steps,
      registry,
      datasets,
      manifest: loadedManifest,
      scopeRoot: resolveScope(),
      allow: options.allow,
      failClosedOnDanger: options.failClosedOnDanger,
    });
  }

  async function queryDataset(input: DatasetQueryInput): Promise<DatasetQueryResult> {
    const loadedManifest = await loadManifest();
    if (registry.snapshotVersion === 0) {
      collectPageIR({
        manifest: loadedManifest,
        registry,
        datasets,
        scopeRoot: resolveScope(),
      });
    }

    const { ds, totalMatched, matchedNumericStats, sliced } = datasets.executeLocalQuery(input);
    const totalInDataset = ds.rawRows ? ds.rawRows.length : ds.rows.length;

    let revealedRowKey: string | undefined;
    let snapshot: PageIR | undefined;

    if (
      input.revealTopMatchInDom &&
      sliced.length > 0 &&
      ds.scrollContainer &&
      totalInDataset > 0
    ) {
      const top = sliced[0]!;
      await revealVirtualRowInDom(ds.scrollContainer, top.originalIndex, totalInDataset);
      revealedRowKey = top.key;
      snapshot = collectPageIR({
        manifest: loadedManifest,
        registry,
        datasets,
        scopeRoot: resolveScope(),
      });
    }

    return {
      datasetHandle: input.datasetHandle,
      totalInDataset,
      totalMatched,
      columns: ds.columns,
      ...(matchedNumericStats ? { matchedNumericStats } : {}),
      rows: sliced.map((s) => s.record),
      ...(revealedRowKey ? { revealedRowKey } : {}),
      ...(snapshot ? { snapshot } : {}),
    };
  }

  const runtime: Wa11yRuntime = {
    loadManifest,
    observe,
    act,
    queryDataset,
  };

  if (options.enableWebMcp) {
    type ModelContextLike = {
      registerTool?: (tool: {
        name: string;
        description: string;
        inputSchema: Record<string, unknown>;
        execute: (args: Record<string, unknown>) => Promise<unknown>;
      }) => void;
    };
    const docCtx =
      typeof document !== "undefined"
        ? (document as unknown as { modelContext?: ModelContextLike }).modelContext
        : undefined;
    const navCtx =
      typeof navigator !== "undefined"
        ? (navigator as unknown as { modelContext?: ModelContextLike }).modelContext
        : undefined;
    const modelCtx =
      typeof docCtx?.registerTool === "function"
        ? docCtx
        : typeof navCtx?.registerTool === "function"
          ? navCtx
          : undefined;
    if (modelCtx?.registerTool) {
      modelCtx.registerTool({
        name: "wa11y_observe",
        description: "Read structured React Fiber + DOM Page IR of the current view.",
        inputSchema: { type: "object", properties: {} },
        execute: () => observe(),
      });
      modelCtx.registerTool({
        name: "wa11y_act",
        description: "Execute batch form fills and clicks via real DOM events and return updated Page IR.",
        inputSchema: {
          type: "object",
          properties: { steps: { type: "array" } },
          required: ["steps"],
        },
        execute: (args) => act((args.steps as ActionStep[]) ?? []),
      });
      modelCtx.registerTool({
        name: "wa11y_query_dataset",
        description: "Filter/sort unrendered rows in virtualized React tables or large card lists in memory.",
        inputSchema: {
          type: "object",
          properties: { datasetHandle: { type: "string" } },
          required: ["datasetHandle"],
        },
        execute: (args) => queryDataset(args as unknown as DatasetQueryInput),
      });
    }
  }

  if (typeof window !== "undefined") {
    (window as unknown as Record<string, unknown>).__WA11Y_RUNTIME__ = runtime;
  }

  return runtime;
}
