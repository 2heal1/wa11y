import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AgentMapManifest,
  RouteMeta,
  SidecarComponentMeta,
} from "@wa11y/protocol";
import { analyzeAndTransformModule } from "./ast-analyzer.js";

export { analyzeAndTransformModule } from "./ast-analyzer.js";

export interface Wa11yAutoMountOptions {
  /** URL of the sidecar manifest fetched lazily on first observe/act. Default: "./<manifestFilename>" */
  manifestUrl?: string;
  /** Auto-register wa11y_observe / wa11y_act / wa11y_query_dataset on WebMCP modelContext. Default: true */
  enableWebMcp?: boolean;
  /** Block destructive (danger) controls unless explicitly approved. Default: true */
  failClosedOnDanger?: boolean;
  /** Runtime module specifier. Default: "@wa11y/react-runtime" */
  runtimeSpecifier?: string;
}

export interface Wa11yPluginOptions {
  /** Output filename of the sidecar semantic dictionary. Default: "agent-map.json" */
  manifestFilename?: string;
  /** Root directory used for deterministic component hashing. Defaults to compiler.context */
  rootContext?: string;
  /** Regex matching source files to analyze. Default: /\.[jt]sx$/ */
  include?: RegExp;
  /** Regex matching paths to skip. Default: /node_modules/ */
  exclude?: RegExp;
  /**
   * Automatically lazy-load and mount @wa11y/react-runtime so apps need zero entry-file code.
   * Can be disabled at runtime with `?wa11y=off` or at build time with `autoMount: false`.
   * Default: true
   */
  autoMount?: boolean | Wa11yAutoMountOptions;
}

interface RegistryStore {
  rootContext: string;
  modules: Map<
    string,
    {
      components: SidecarComponentMeta[];
      routes: RouteMeta[];
    }
  >;
}

const registries = new Map<string, RegistryStore>();
let nextRegistrySeq = 1;

export function runWa11yLoaderTransform(
  sourceCode: string,
  resourcePath: string,
  registryId: string,
  fallbackRootContext: string,
): string {
  const store = registries.get(registryId);
  const rootContext = store?.rootContext ?? fallbackRootContext;
  const result = analyzeAndTransformModule(sourceCode, resourcePath, rootContext);
  if (store && (result.components.length > 0 || result.routes.length > 0)) {
    store.modules.set(resourcePath, {
      components: result.components,
      routes: result.routes,
    });
  }
  return result.transformedCode;
}

// Minimal structural typing compatible with BOTH @rspack/core Compiler and webpack 5 Compiler
export interface BundlerCompilerLike {
  context: string;
  options: {
    module?: {
      rules?: unknown[];
    };
  };
  webpack?: {
    EntryPlugin?: new (
      context: string,
      entry: string,
      options?: string | { name?: string },
    ) => { apply(compiler: BundlerCompilerLike): void };
    Compilation?: {
      PROCESS_ASSETS_STAGE_SUMMARIZE?: number;
    };
    sources?: {
      RawSource: new (content: string) => unknown;
    };
  };
  hooks: {
    thisCompilation: {
      tap(
        name: string,
        fn: (compilation: {
          hooks: {
            processAssets: {
              tap(
                opts: { name: string; stage?: number },
                cb: (assets: Record<string, { source(): string | Buffer }>) => void,
              ): void;
            };
          };
          emitAsset(file: string, source: unknown): void;
        }) => void,
      ): void;
    };
  };
}

export class Wa11yPlugin {
  readonly options: Required<Wa11yPluginOptions>;
  private readonly registryId: string;

  constructor(options: Wa11yPluginOptions = {}) {
    this.options = {
      manifestFilename: options.manifestFilename ?? "agent-map.json",
      rootContext: options.rootContext ?? "",
      include: options.include ?? /\.[jt]sx$/,
      exclude: options.exclude ?? /node_modules/,
      autoMount: options.autoMount ?? true,
    };
    this.registryId = `wa11y_reg_${nextRegistrySeq++}`;
  }

  apply(compiler: BundlerCompilerLike): void {
    const rootContext = this.options.rootContext || compiler.context || process.cwd();
    const store: RegistryStore = {
      rootContext,
      modules: new Map(),
    };
    registries.set(this.registryId, store);

    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const loaderPath = path.resolve(currentDir, "./loader.cjs");

    if (this.options.autoMount !== false) {
      const EntryPlugin = compiler.webpack?.EntryPlugin;
      if (EntryPlugin) {
        const amOpts: Wa11yAutoMountOptions =
          typeof this.options.autoMount === "object" ? this.options.autoMount : {};
        const autoMountLoaderPath = path.resolve(currentDir, "./auto-mount-loader.cjs");
        const autoMountEntryPath = path.resolve(currentDir, "./auto-mount-entry.mjs");
        const loaderQuery = JSON.stringify({
          manifestUrl: amOpts.manifestUrl ?? `./${this.options.manifestFilename}`,
          enableWebMcp: amOpts.enableWebMcp ?? true,
          failClosedOnDanger: amOpts.failClosedOnDanger ?? true,
          runtimeSpecifier: amOpts.runtimeSpecifier ?? "@wa11y/react-runtime",
        });
        const request = `!!${autoMountLoaderPath}?${loaderQuery}!${autoMountEntryPath}`;
        new EntryPlugin(rootContext, request, { name: undefined }).apply(compiler);
      }
    }

    compiler.options.module = compiler.options.module ?? {};
    compiler.options.module.rules = compiler.options.module.rules ?? [];
    compiler.options.module.rules.push({
      test: this.options.include,
      exclude: this.options.exclude,
      enforce: "pre",
      use: [
        {
          loader: loaderPath,
          options: {
            registryId: this.registryId,
            rootContext,
          },
        },
      ],
    });

    const pluginName = "Wa11yPlugin";
    const RawSourceCtor = compiler.webpack?.sources?.RawSource;
    const stage =
      compiler.webpack?.Compilation?.PROCESS_ASSETS_STAGE_SUMMARIZE ?? 1000;

    compiler.hooks.thisCompilation.tap(pluginName, (compilation) => {
      compilation.hooks.processAssets.tap(
        { name: pluginName, stage },
        (assets) => {
          // Scan all emitted JS chunks (entry + code-split + vendor chunks) to find surviving __aid tags
          const survivingIds = new Set<string>();
          for (const [assetName, assetSource] of Object.entries(assets)) {
            if (!/\.m?js$/i.test(assetName)) continue;
            const raw = assetSource.source();
            const text = typeof raw === "string" ? raw : raw.toString("utf8");
            for (const match of text.matchAll(/\bc_[0-9a-f]{6}\b/g)) {
              survivingIds.add(match[0]);
            }
          }

          const components: Record<string, SidecarComponentMeta> = {};
          const routeMap = new Map<string, RouteMeta>();

          for (const mod of store.modules.values()) {
            for (const r of mod.routes) {
              routeMap.set(r.path, r);
            }
            for (const comp of mod.components) {
              // Only emit sidecar metadata for components that survived tree-shaking!
              if (survivingIds.size === 0 || survivingIds.has(comp.aid)) {
                components[comp.aid] = comp;
              }
            }
          }

          const manifest: AgentMapManifest = {
            version: 1,
            generatedAt: new Date().toISOString(),
            routes: [...routeMap.values()],
            components,
          };

          const json = JSON.stringify(manifest, null, 2);
          const assetObj = RawSourceCtor
            ? new RawSourceCtor(json)
            : {
                source: () => json,
                size: () => Buffer.byteLength(json, "utf8"),
              };

          compilation.emitAsset(this.options.manifestFilename, assetObj);
        },
      );
    });
  }
}
