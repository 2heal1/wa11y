# wa11y 原理与实现

> 本文面向希望理解 wa11y 底层机制的前端架构师与 Agent 工程开发者。具体函数签名与配置项请参阅独立文档 [API](./api.md)。

wa11y 在不重写前端框架、不要求业务代码手写 Agent Tool 的前提下，将一份 React 应用在构建期拆分为**给人浏览的正常 JS 产物**与**给 Agent 消费的静态语义旁路**，并在浏览器运行期结合 React Fiber 树与实时 DOM，为任意 Agent 宿主提供紧凑、精确、可执行的结构化页面表示（Page IR）。

![wa11y 双产物架构](./assets/architecture-light.svg)

## 核心架构总览

常规的网页自动化方案通常面临两难：

- **纯视觉或纯 DOM 方案（如截图坐标、Accessibility Tree）**：零侵入，但在现代 React 企业应用里会遇到大量盲区——ECharts `<canvas>` 图表在 DOM 里是空的、虚拟滚动长表在 DOM 里只挂着 15 行、关闭态的 Portal 下拉框不存在于 DOM、按钮置灰原因无法从 `disabled` 属性反推，且长列表会把上下文撑爆。
- **手写业务 Tool 方案（如 WebMCP / 应用内手写工具注册）**：语义明确、Token 省，但每个业务页面都要编写并长期维护大量 JSON Schema、事件监听与异步状态同步代码（例如 Google 官方 2 页面机票搜索示例就写了 473 行胶水代码），而且一旦业务新增字段未同步写进 Tool，Agent 就会出现覆盖盲区。

wa11y 取两条路线的交集：

1. **构建期静态提取**：通过统一的 Rspack / Webpack 5 插件在编译前置阶段做 AST 分析，把组件角色、Props / State 名称、按钮禁用表达式和路由表剥离到独立的旁路文件 `agent-map.json`，主 JS 产物仅增加一个约 10 字节的纯标记属性 `__aid`。
2. **运行期 Fiber 与 DOM 交叉验证**：在浏览器里通过 `@wa11y/react-runtime` 读取 React 已提交的 `current` Fiber 树并与真实 DOM 可见性做交集校验，同时穿透第三方重组件（ECharts、虚拟表、Portal 下拉、范围滑块），输出摘要化后的 `PageIR`。
3. **统一三原语执行层**：对上层 Agent 只暴露 `page_observe`、`page_act`、`dataset_query` 三个与具体业务无关的通用工具；写操作执行完后自动等待路由与异步请求稳定，并直接带回最新快照。

## 构建期双产物与分块拼接

构建期能力位于 `packages/bundler-webpack`，通过标准 Loader 与 `processAssets` 钩子同时兼容 Rspack 1.x 与 Webpack 5。

### 无副作用标记与 Tree-Shaking 保护

业务源码中的每个 React 组件在 `pre` 阶段经过 TypeScript AST 分析，生成一个确定性哈希 ID（如 `c_a1b2c3`），并以无副作用包裹的形式挂到组件函数上：

```js
/*#__NO_SIDE_EFFECTS__*/
function __wa11y_tag(fn, id) {
  fn.__aid = id;
  return fn;
}
export const CheckoutForm = /*#__PURE__*/ __wa11y_tag(function CheckoutForm() { ... }, "c_9f3a21");
```

采用 `/*#__PURE__*/` 与 `/*#__NO_SIDE_EFFECTS__*/` 标记的原因是防止打包器把挂属性语句误判为顶层副作用：如果某个组件在当前构建中未被任何入口引用，Tree-Shaking 依然可以将其彻底裁剪。

### 跨 Chunk 拼接与死代码剔除

真实业务产物往往包含多个异步分块（如 `React.lazy` 懒加载路由、公共 `vendor` 分块）。在 `compilation.hooks.processAssets` 的 `SUMMARIZE` 阶段，插件会扫描所有最终产出的 `.js` / `.mjs` 资源：

1. 收集所有存活在最终产物中的 `c_[0-9a-f]{6}` 标识集合；
2. 过滤掉在 AST 阶段分析过、但最终被 Tree-Shaking 删除的组件元数据；
3. 将所有存活组件（无论落在主包还是任意异步 Chunk）与静态提取的 `<Route>` 路由目录合并为一份单一的 `agent-map.json`。

对于普通人类访客，浏览器完全不会请求 `agent-map.json`，实测主业务代码 gzip 增量仅在百字节量级；只有当 Agent 运行时启动时才会按需拉取该旁路字典。

## 运行期 React Fiber 与 DOM 交叉验证

仅靠构建期静态信息不足以描述动态页面（例如异步拉回来的数据、条件渲染分支、用户输入后的实时状态），而仅靠 React Fiber 树也可能误报被 CSS 隐藏的节点。因此 `packages/react-runtime` 在每次观测时执行双向交叉校验：

- **只读已提交树**：从业务根 DOM 节点的 `__reactFiber$` / `__reactContainer$` 入口出发，始终读取已提交的 `current` Fiber 树，避开并发渲染中途尚未提交的 `workInProgress` 脏状态。
- **可见性与焦点栈裁剪**：
  - 节点必须满足 `isConnected`、非 `display: none` / `visibility: hidden` / `opacity: 0`、且 `getBoundingClientRect()` 宽高大于 0，才进入可交互清单（折叠在 `<details>` 内的表单控件除外，会标记 `collapsedInDetails: true` 并在填值前自动展开）；
  - 当页面存在可见弹窗（`dialog[open]`、`role="dialog"[aria-modal="true"]`、Ant Design Modal / Drawer）时，交互作用域自动锁定到最顶层弹窗，避免 Agent 误点被遮挡的背景按钮。
- **静态语义反查**：对每个可见控件或区域，沿 Fiber `return` 链向上查找最近的 `__aid`，从已加载的 `agent-map.json` 关联出组件名与 `disabledRules`。当提交按钮处于 `disabled` 状态时，直接附带 `disabledBecause`（例如 `!agreedToTerms`），Agent 无需盲猜前置条件。

## 重组件适配器与 Page IR 摘要化

在复杂企业后台或数据密集型页面里，有两个决定成败的工程问题：**第三方重组件不可见**与**长列表 Token 膨胀**。

### 第三方重组件适配器

`packages/react-runtime/src/adapters.ts` 针对常见的非原生 React 组件提供了通用的 Fiber 级适配，无需业务方配合：

- **Portal 下拉选择器（Ant Design / Radix UI）**：即便下拉面板处于关闭状态（DOM 中不存在选项节点），也直接从组件 Fiber 的 `memoizedProps.options` 或未挂载的 ReactElement 子树中恢复全量 `{ value, label }` 选项；填值时优先走真实 Pointer / Click 事件，并自动处理 Radix 展开态的 `Escape` 焦点释放。
- **范围滑块（rc-slider / AntD Slider / Radix Slider）**：识别 `role="slider"` 手柄并向上读取父级 Fiber 的 `min`、`max`、`value` 与 `onChange`，将双滑块合并为单个 `kind: "slider"` 字段；Agent 传入 `[min, max]` 数组即可精准设定价格或时间区间，无需模拟像素拖拽。
- **ECharts 图表**：从挂载 `<canvas>` 的组件 Fiber Props 与 Hooks 中提取 `option.series`、`xAxis` 与 `title`，计算每个系列的 `min`、`max`、`sum`、`avg` 与最新点，让 Agent 直接读取精确数值而非看图猜数字。
- **虚拟滚动大表（如 TanStack Virtual）**：DOM 里往往只渲染视口内的十几行，wa11y 从表格或虚拟列表组件的 Fiber Props 中定位全量内存数组，注册到运行时数据集仓库。

### Page IR 摘要化机制

**Page IR（Page Intermediate Representation，页面中间表示）** 是 wa11y 放在「原始 DOM / 像素截图」与「大模型」之间的一层轻量 JSON 快照。就像编译器把源码降维成 IR 再交给后端一样，wa11y 把只服务于人类排版的 `<div>` 嵌套、样式类与重复 DOM 节点剥离掉，只保留 Agent 决策和执行所需的 4 类最小信息：**页面上下文与路由**（`page` / `sections`）、**带短 `ref` 的可交互控件**（`forms` / `actions`，含 `disabledBecause` 与 `danger` 标记）、**摘要化的结构化数据表与图表**（`tables` / `media`，含统计值与 `datasetHandle`）、以及**顶层弹窗焦点**（`activeModal`）。

下图是线上 [examples/react-flightsearch](../examples/react-flightsearch)（`LON → NYC`，共 68 个航班）在同一时刻的真实对照：原始 `innerHTML` 为 **84,163 字符**，经 wa11y 压缩后传给 Agent 的 `PageIR` 仅 **5,784 字符（压缩 14.5×，减少 93.1%）**，且可以直接用单次 `wa11y_act` 精准完成 4 项筛选：

![Page IR 实测对照](./assets/page-ir-example-zh.png)

为了避免重复列表把单轮上下文撑爆，`page-ir.ts` 采用「渐进式展开」策略压缩输出体积：

1. **长卡片列表与大表自动摘要**：当同一父容器下渲染出 8 个及以上的重复卡片（或任意数据表格）时，运行时从容器或卡片 Fiber 提取结构化全量数组，注册为内存 `datasetHandle`（如 `ds_list_1`）。`PageIR` 中不再平铺全部卡片全文，而是只输出：
   - 精确总数 `totalRows` 与当前 DOM 渲染数 `renderedInDomRows`；
   - 自动计算的数值统计 `numericStats`（每列数值的 `min`、`max`、`sum`）与枚举分布 `enumCounts`；
   - 前 5 条代表性样本 `rows`。
   当问题涉及总数、极值或分布时，模型直接从摘要零轮次作答；需要筛选、排序或查找特定条目时，调用 `dataset_query` 在浏览器内存 1ms 内返回精确切片。如果虚拟行尚未挂载到 DOM，传入 `revealTopMatchInDom: true` 可自动滚动容器将该行挂载出来并返回其行操作 ref。
2. **共享选项词典去重**：多个 `<input list="...">` 引用同一个 `<datalist>` 时，选项列表只在顶层 `sharedOptions` 中序列化一次，字段内通过 `optionsRef` 引用。
3. **历史快照滑动压缩**：在 `@wa11y/agent` 的多轮对话循环中，始终只保留最近 2 份完整 `PageIR` 快照，更早的过期快照自动折叠为单行状态摘要，防止多步长链路中 Input Token 呈平方级增长。

## 事件执行与异步稳定等待

Agent 通过 `page_act(steps)` 可以把**同一页面内的多个确定性操作合并成一次调用**（例如一次性填写表单全部字段、勾选复选框、调节滑块并点击提交），显著减少 LLM 往返次数。

底层执行器 `packages/react-runtime/src/executor.ts` 的关键保障包括：

- **React 受控输入驱动**：不使用容易失效的简单 `el.value = ...`，而是通过 `HTMLInputElement.prototype.value` / `HTMLTextAreaElement.prototype.value` 原生 setter 写入，并同步重置 React 内部 `_valueTracker`，再派发 `input` 与 `change` 事件，确保 React 受控状态立即刷新。
- **路由变化自动中断批处理**：如果批次中的某一步 `click` 触发了 URL 跳转，后续针对旧页面 ref 的步骤不会盲目继续执行，而是自动进入等待阶段。
- **智能静默等待与快照回执**：执行完毕后，通过 `MutationObserver` 结合页面 `role="status"` / `aria-busy="true"` / `.ant-spin-spinning` 加载指示器检测，等待 DOM 静默窗口（同页 40ms、跨路由 65ms，最长 2.5s），随后自动采集并返回最新 `PageIR` 作为本次 `page_act` 的回执——模型无需额外多发一轮 `page_observe`。

## 运行限制与默认边界

以下边界在接入前需要了解：

- **框架前提**：当前运行期深度依赖 React Fiber 内部属性（兼容 React 18 / 19），不适用于纯原生 HTML 或 Vue / Angular 页面；如果页面完全没有 React Fiber，运行时会退化为纯 DOM 采集，无法读取闭态 Portal、ECharts 内存数据或虚拟表未渲染行。
- **构建器范围**：构建插件目前支持 Rspack 1.x 与 Webpack 5（含 Rsbuild 等上层封装）；Vite 与 Next.js App Router 适配器尚未提供，但运行期 `@wa11y/react-runtime` 可脱离构建插件独立工作（此时缺失 `disabledBecause` 静态规则与全局 `knownRoutes`，其余 Fiber 感知与执行能力正常生效）。
- **单批操作边界**：`page_act` 内的 `ref`（如 `f1`、`a3`）仅在当前 `snapshotVersion` 内有效；任何页面跳转或条件渲染导致元素卸载后，模型必须使用回执中附带的新 `snapshot` ref。
- **默认截断配额**：长卡片列表达到 8 条自动触发摘要化（内联前 5 条）；标准表格默认内联前 10 行；`<datalist>` 单表最多采集前 40 项；ECharts 单系列最多内联 60 个数据点；历史对话默认保留最近 2 份完整快照。
- **确认与权限策略**：wa11y 运行时本身不内置高风险操作拦截弹窗；如果宿主应用需要在支付、删除等操作前强制人工确认，应在 Agent 宿主层（或 WebMCP 宿主扩展）对 `page_act` 的目标按钮做策略拦截。
