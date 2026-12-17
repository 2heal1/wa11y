# API

> 本文档按模块角色分组列出 wa11y 全部公开导出。设计原理与工作流请参阅 [原理与实现](./architecture.md)。

## 构建插件

由 `@wa11y/bundler-webpack` 导出，同时兼容 Rspack 1.x 与 Webpack 5。

### Wa11yPlugin

```ts
new Wa11yPlugin(options?: Wa11yPluginOptions)
```

| 参数 | 类型 | 必填 / 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `manifestFilename` | `string` | 否 / `"agent-map.json"` | 输出的旁路语义字典文件名 |
| `rootContext` | `string` | 否 / `compiler.context` | 计算确定性组件哈希 `__aid` 时使用的项目根目录 |
| `include` | `RegExp` | 否 / `/\.[jt]sx$/` | 需要进行 AST 分析与标记的源码匹配正则 |
| `exclude` | `RegExp` | 否 / `/node_modules/` | 跳过分析的路径正则 |

**返回值**：可注册到 Rspack `plugins`、Rsbuild `tools.rspack.plugins` 或 Webpack `plugins` 数组中的插件实例。

### analyzeAndTransformModule

```ts
analyzeAndTransformModule(sourceCode: string, resourcePath: string, rootContext: string): ModuleAnalysisResult
```

| 参数 | 类型 | 必填 / 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `sourceCode` | `string` | 是 | 原始 `.tsx` / `.jsx` 模块源码 |
| `resourcePath` | `string` | 是 | 模块文件的绝对路径 |
| `rootContext` | `string` | 是 | 用于生成相对路径与稳定组件 ID 的根目录 |

**返回值**：包含转换后代码 `transformedCode`、提取出的组件元数据数组 `components` 与静态路由数组 `routes` 的分析结果对象，适合在自定义构建脚本或单测中直接调用。

---

## 浏览器运行时

由 `@wa11y/react-runtime` 导出，运行于浏览器页面环境。

### createWa11yRuntime

```ts
createWa11yRuntime(options?: Wa11yRuntimeOptions): Wa11yRuntime
```

| 参数 | 类型 | 必填 / 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `manifestUrl` | `string` | 否 / `"/agent-map.json"` | 懒加载构建期旁路字典的请求地址 |
| `manifest` | `AgentMapManifest \| null` | 否 / `undefined` | 直接传入已预加载的字典对象；传入后跳过网络请求 |
| `getScopeRoot` | `() => Element` | 否 / `() => document.body` | 限定观测与操作作用域的根容器（页面内嵌助手时建议指向业务主容器以排除侧边栏自身） |
| `enableWebMcp` | `boolean` | 否 / `false` | 开启后，若浏览器存在 `document.modelContext.registerTool` 或 `navigator.modelContext.registerTool`，自动注册 `wa11y_observe`、`wa11y_act`、`wa11y_query_dataset` |
| `allow` | `Wa11yAllowCallback` | 否 / `undefined` | 点击高危（`danger`）按钮前的审批回调；返回 `true` 放行，返回 `false` 或拒绝原因字符串则拦截 |
| `failClosedOnDanger` | `boolean` | 否 / `true` | 未提供 `allow` 回调时，是否默认拦截高危破坏性按钮（Fail-Closed 安全门禁） |

**返回值**：`Wa11yRuntime` 实例（同时会挂载到 `window.__WA11Y_RUNTIME__`），提供以下 4 个异步方法：

| 方法 | 签名 | 说明 |
| :--- | :--- | :--- |
| `loadManifest` | `() => Promise<AgentMapManifest \| null>` | 加载并缓存 `agent-map.json`，失败时静默降级返回 `null` |
| `observe` | `() => Promise<PageIR>` | 采集当前页面的 React Fiber × DOM 结构化快照，刷新所有 `ref` 与内存数据集句柄 |
| `act` | `(steps: ActionStep[]) => Promise<ActionReceipt>` | 按顺序执行批量填值与点击，等待异步稳定后返回执行回执与最新 `PageIR` |
| `queryDataset` | `(input: DatasetQueryInput) => Promise<DatasetQueryResult>` | 对已注册的虚拟表或长卡片列表执行内存过滤、范围查询、排序与可选的虚拟行 DOM 滚动暴露 |

---

## Agent 调度器

由 `@wa11y/agent` 导出，提供兼容 OpenAI Chat Completions 协议（如 DeepSeek）的轻量工具调用循环。

### runWa11yAgent

```ts
runWa11yAgent(options: RunWa11yAgentOptions): Promise<AgentRunSummary>
```

| 参数 | 类型 | 必填 / 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `apiKey` | `string` | 是 | 模型服务的 Bearer API Key（走本地无鉴权代理时可传占位字符串） |
| `prompt` | `string` | 是 | 发送给 Agent 的自然语言任务指令 |
| `bridge` | `Wa11yExecutorBridge` | 是 | 实现 `observe`、`act`、`queryDataset` 的运行时桥接对象（浏览器内可直接传 `Wa11yRuntime`，Node 侧可包一层 Playwright `page.evaluate`） |
| `baseURL` | `string` | 否 / `"https://api.deepseek.com"` | OpenAI 兼容接口的基础地址 |
| `model` | `string` | 否 / `"deepseek-chat"` | 模型名称（如 `"deepseek-flash"`） |
| `maxSteps` | `number` | 否 / `16` | 单次任务允许的最大 LLM 推理步数 |
| `fetchImpl` | `typeof fetch` | 否 / 全局 `fetch` | 自定义 `fetch` 实现，便于注入代理或单测 Mock |

**返回值**：`AgentRunSummary`，包含任务状态（`"completed" | "error" | "max_steps"`）、最终文本回复 `output`、总耗时 `durationMs`、请求轮次 `llmRequests`、工具调用序列 `toolCalls` 以及按步与汇总的 Token 遥测数据 `totals`。

---

## 协议类型

由 `@wa11y/protocol` 导出，作为构建插件、浏览器运行时与 Agent 宿主之间的共享数据结构。

<details>
<summary>完整类型定义</summary>

```ts
export interface PageIR {
  snapshotVersion: number;
  page: {
    url: string;
    pathname: string;
    search: string;
    title: string;
    readiness: "settled" | "loading";
    mountedComponents: string[];
    activeModal?: { title: string; ownerComponent?: string };
    knownRoutes?: string[];
  };
  alerts: string[];
  headings: string[];
  sections: InfoSectionIR[];
  tables: TableIR[];
  forms: FormIR[];
  actions: ActionIR[];
  sharedOptions?: Record<string, SelectOptionIR[]>;
  media?: MediaPointerIR[];
}

export interface FormFieldIR {
  ref: string;
  label: string;
  name?: string;
  kind: "text" | "number" | "tel" | "date" | "textarea" | "select" | "checkbox" | "radio" | "slider";
  adapter?: "native" | "antd-select" | "radix-select" | "switch" | "slider";
  value: string | number | boolean | number[];
  min?: number;
  max?: number;
  required?: boolean;
  disabled?: boolean;
  pattern?: string;
  placeholder?: string;
  group?: string;
  collapsedInDetails?: boolean;
  options?: SelectOptionIR[];
  optionsRef?: string;
}

export interface TableIR {
  id: string;
  ownerComponent?: string;
  datasetHandle: string;
  totalRows: number;
  renderedInDomRows: number;
  virtualized?: boolean;
  columns: string[];
  numericStats?: Record<string, { min: number; max: number; sum: number }>;
  enumCounts?: Record<string, Record<string, number>>;
  rows: TableRowIR[];
  truncated?: boolean;
}

export type ActionStep =
  | { op: "fill"; ref: string; value: string | number | boolean | number[] }
  | { op: "click"; ref: string };

export interface ActionReceipt {
  ok: boolean;
  urlBefore: string;
  urlAfter: string;
  navigated: boolean;
  settledMs: number;
  stepsRun: Array<{
    index: number;
    op: "fill" | "click";
    ref: string;
    ok: boolean;
    detail?: string;
    error?: string;
  }>;
  alertsTriggered: string[];
  snapshot: PageIR;
}

export interface DatasetQueryInput {
  datasetHandle: string;
  containsText?: string;
  whereEquals?: Record<string, string | number | boolean>;
  whereRange?: Record<string, { min?: number; max?: number }>;
  sortBy?: string;
  limit?: number;
  offset?: number;
  revealTopMatchInDom?: boolean;
}
```

</details>
