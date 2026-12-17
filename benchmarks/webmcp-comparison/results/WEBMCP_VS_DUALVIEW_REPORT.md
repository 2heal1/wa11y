# WebMCP (手写 Tool) vs DualView (0 手写 Tool) 实测对比

- **目标应用**：Google Chrome Labs 官方 React Demo `GoogleChromeLabs/webmcp-tools/demos/react-flightsearch`（未修改业务代码）
- **评测模型**：`deepseek-flash`（双侧同一 API、同一浏览器环境）
- **Page IR 摘要化状态**：已启用（重复卡片列表自动 Fiber 提取 + `datasetHandle` + 统计摘要、共享 `<datalist>` 去重、最近 2 份快照压缩）
- **接入代码量对比**：
  - **WebMCP**：业务方手写 **473 行** 胶水代码（`src/webmcp.ts` 303 行 JSON Schema + `CustomEvent` 异步回执，外加 `FlightSearch.tsx` / `FlightResults.tsx` 内约 170 行事件监听与状态同步 + `use-webmcp-tool` 依赖）
  - **DualView**：**0 行业务 Tool 代码**（纯 React Fiber 感知 + 通用 `rc-slider`/`<datalist>`/表单/卡片摘要适配）

## 汇总对比

| 指标 | WebMCP (手写 473 行 Tool) | DualView (0 行手写 Tool，摘要化后) | 变化对比 |
| :--- | :---: | :---: | :---: |
| **全部 6 题通过率（含 OOD 未注册字段）** | **5/6** | **6/6** | DualView 全通（无 OOD 盲区） |
| **标准 5 题通过率（WebMCP 覆盖范围内）** | **5/5** | **5/5** | 持平 |
| **标准 5 题总耗时** | 25.13s | **16.84s** | **快 33.0%** |
| **标准 5 题 LLM 轮次** | 28 轮 | **19 轮** | **少 32.1%** |
| **标准 5 题总 Token** | 109.7k | **93.7k** | **省 14.6%**（摘要化前为 182.4k，优化降幅 **-48.6%**） |
| **全部 6 题总耗时** | 27.97s | **17.87s** | **快 36.1%** |
| **全部 6 题总 Token** | 119.3k | **97.0k** | **省 18.7%**（摘要化前为 240.1k，优化降幅 **-59.6%**） |

## 分任务明细

| 任务 | WebMCP (手写 Tool) | DualView (0 手写 Tool，摘要化后) |
| :--- | :--- | :--- |
| t1-search-roundtrip (往返航班搜索 (LON → NYC, 2人)) | ✅ PASS (3.97s / 3轮 / 10.7k tok) | ✅ PASS (2.85s / 4轮 / 17.6k tok) |
| t2-filter-multicondition (组合筛选 (直飞 + Delta/AA + <$600)) | ✅ PASS (9.06s / 11轮 / 39.2k tok) | ✅ PASS (5.13s / 5轮 / 27.1k tok) |
| t3-filter-time-slider (时间滑块筛选 (起飞 09:00–17:00)) | ✅ PASS (3.21s / 3轮 / 6.8k tok) | ✅ PASS (2.81s / 3轮 / 14.6k tok) |
| t4-filter-origin-lhr (指定出发机场筛选 (Heathrow LHR)) | ✅ PASS (4.02s / 4轮 / 26.1k tok) | ✅ PASS (2.38s / 3轮 / 14.0k tok) |
| t5-search-filter-reset (跨页多步 (搜 SFO→RIO → 筛直飞 → 重置)) | ✅ PASS (4.86s / 7轮 / 26.9k tok) | ✅ PASS (3.67s / 4轮 / 20.5k tok) |
| t6-ood-read-header-state (未注册字段 OOD (读取当前搜索乘客数/行程类型/出发日期)) | ❌ FAIL (2.84s / 2轮 / 9.5k tok) | ✅ PASS (1.03s / 1轮 / 3.3k tok) |


## 补充对照：Browser Use (`browser-use@1.0.12`)

同模型 `deepseek-flash`（`DeepSeek-V4.1-Flash`，默认模式允许视觉 `use_vision=True`，`judge=False`，`max_steps=20`，通过 CDP 附着到已预打开的目标页 `1440×900`）。原始结果见 `browser-use-flightsearch.json`。

- **全部 6 题通过率**：**5/6**（`t2` 拖动 `rc-slider` 价格滑块停在 `$598` 而非 `$600`；`t3` 触发 1 张截图）
- **标准 5 题**：耗时 **159.72s** / **81 步**（vs wa11y `16.84s` / `19` 轮，快 **9.5×**）
- **全部 6 题**：耗时 **173.54s** / **90 步** / **1,030.4k tok**（`1,004.9k` in / `25.4k` out；vs wa11y `17.87s` / `97.0k tok`，快 **9.7×**、省 **10.6×** Token）
