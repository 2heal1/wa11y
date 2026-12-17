import type { SelectOptionIR } from "@wa11y/protocol";
import {
  getFiberFromElement,
  isDomElementVisible,
  type ReactFiberLike,
} from "./fiber-walker.js";

function cleanText(val: unknown): string {
  if (val === null || val === undefined || typeof val === "boolean") return "";
  if (typeof val === "string" || typeof val === "number") {
    return String(val).replace(/\s+/g, " ").trim();
  }
  if (Array.isArray(val)) {
    return val.map(cleanText).filter(Boolean).join(" ");
  }
  // ReactElement inspection: extract props.children text
  if (typeof val === "object" && "props" in (val as Record<string, unknown>)) {
    const props = (val as { props?: { children?: unknown; label?: unknown } }).props;
    if (props?.children !== undefined) return cleanText(props.children);
    if (props?.label !== undefined) return cleanText(props.label);
  }
  return "";
}

/**
 * Recursively walk unmounted JSX ReactElement trees (e.g. closed Radix <Select.Portal><Select.Item value="x">Label</Select.Item>)
 * to extract { value, label } pairs even when the Portal is completely absent from the DOM!
 */
function extractOptionsFromReactElements(
  node: unknown,
  out: SelectOptionIR[],
  seen: Set<string>,
  depth = 0,
): void {
  if (!node || depth > 10) return;
  if (Array.isArray(node)) {
    for (const item of node) extractOptionsFromReactElements(item, out, seen, depth + 1);
    return;
  }
  if (typeof node !== "object") return;

  const rec = node as { props?: Record<string, unknown> };
  const props = rec.props;
  if (!props || typeof props !== "object") return;

  if (
    (typeof props.value === "string" || typeof props.value === "number") &&
    props.children !== undefined &&
    // Distinguish Item/Option elements from Select.Root (which also has value + complex children)
    !Array.isArray(props.children)
  ) {
    const valStr = String(props.value);
    const labelStr = cleanText(props.children) || cleanText(props.label) || valStr;
    if (!seen.has(valStr)) {
      seen.add(valStr);
      out.push({ value: valStr, label: labelStr });
    }
  } else if (
    (typeof props.value === "string" || typeof props.value === "number") &&
    typeof props.label === "string"
  ) {
    const valStr = String(props.value);
    if (!seen.has(valStr)) {
      seen.add(valStr);
      out.push({ value: valStr, label: props.label });
    }
  }

  if (props.children !== undefined) {
    extractOptionsFromReactElements(props.children, out, seen, depth + 1);
  }
}

export interface CustomSelectBinding {
  value: string;
  options: SelectOptionIR[];
  rawValueMap?: Map<string, unknown>;
  multiple?: boolean;
  onChange?: (val: unknown, option?: unknown) => void;
  disabled?: boolean;
  adapterKind: "antd-select" | "radix-select" | "custom-combobox";
}

export interface CustomRangePickerBinding {
  containerEl: HTMLElement;
  value: string[];
  onChange: (dateStrings: string[], dates?: unknown) => void;
  disabled?: boolean;
}

export function inspectRangePickerFiber(el: HTMLElement): CustomRangePickerBinding | null {
  const containerEl =
    el.closest<HTMLElement>(".arco-picker-range, .ant-picker-range") ?? el;
  let cur = getFiberFromElement(containerEl);
  let depth = 0;
  let best: CustomRangePickerBinding | null = null;
  while (cur && depth < 14) {
    depth++;
    const props = cur.memoizedProps;
    if (props && typeof props === "object" && typeof props.onChange === "function") {
      // Stop before Form / Card containers; pick the outermost RangePicker Fiber (above Trigger),
      // skipping the inner RangeInput DOM-event wrapper (which carries `popupVisible` / `onChange(e)`).
      if ("form" in props || "onSubmit" in props || "layout" in props) break;
      const isInnerInput = props.popupVisible !== undefined && typeof props.onClick === "function";
      const typeObj = cur.type as { displayName?: string; name?: string } | string | null;
      const typeName =
        typeof typeObj === "object" || typeof typeObj === "function"
          ? typeObj?.displayName || typeObj?.name || ""
          : "";
      const isNamedPicker = /RangePicker|DatePicker|Picker/i.test(typeName);
      const rawVal = props.value ?? props.defaultValue;
      const isPicker =
        isNamedPicker ||
        (!isInnerInput &&
          (Array.isArray(rawVal) ||
            props.mode !== undefined ||
            props.disabledDate !== undefined ||
            (props.id !== undefined && "value" in props)));
      if (isPicker && !isInnerInput) {
        const inputs = Array.from(containerEl.querySelectorAll<HTMLInputElement>("input"));
        const domVals = inputs.map((i) => i.value.trim()).filter(Boolean);
        best = {
          containerEl,
          value: domVals,
          onChange: props.onChange as (dateStrings: string[], dates?: unknown) => void,
          disabled: props.disabled === true,
        };
      }
    }
    cur = cur.return;
  }
  return best;
}

export interface CustomSliderBinding {
  containerEl: HTMLElement;
  min: number;
  max: number;
  value: number | number[];
  isRange: boolean;
  onChange: (val: number | number[]) => void;
  disabled?: boolean;
}

/**
 * Inspects Fiber ancestors of a custom slider handle (`[role="slider"]` — rc-slider, AntD Slider, Radix Slider, MUI Slider)
 * to recover exact min/max/value/onChange directly from React Fiber props.
 */
export function inspectSliderFiber(handleEl: HTMLElement): CustomSliderBinding | null {
  const containerEl =
    handleEl.closest<HTMLElement>(".rc-slider, .ant-slider, [data-radix-slider-root], .MuiSlider-root") ??
    handleEl.parentElement ??
    handleEl;

  let cur = getFiberFromElement(handleEl) ?? getFiberFromElement(containerEl);
  let depth = 0;

  while (cur && depth < 16) {
    depth++;
    const props = cur.memoizedProps;
    if (props && typeof props === "object") {
      const min = typeof props.min === "number" ? props.min : undefined;
      const max = typeof props.max === "number" ? props.max : undefined;
      const onChange =
        typeof props.onChange === "function"
          ? (props.onChange as (val: number | number[]) => void)
          : typeof props.onValueChange === "function"
            ? (props.onValueChange as (val: number | number[]) => void)
            : typeof props.onPriceChange === "function"
              ? (props.onPriceChange as (val: number | number[]) => void)
              : undefined;

      if (min !== undefined && max !== undefined && onChange) {
        const rawVal = props.value ?? props.defaultValue;
        const isRange = Boolean(props.range) || Array.isArray(rawVal);
        const value: number | number[] = Array.isArray(rawVal)
          ? rawVal.map((n) => Number(n))
          : typeof rawVal === "number"
            ? rawVal
            : isRange
              ? [min, max]
              : min;
        return {
          containerEl,
          min,
          max,
          value,
          isRange,
          onChange,
          disabled: props.disabled === true,
        };
      }
    }
    cur = cur.return;
  }

  return null;
}

function isScalarRecord(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  if ("$$typeof" in (val as Record<string, unknown>)) return false; // skip ReactElements
  const entries = Object.entries(val as Record<string, unknown>);
  if (entries.length < 2 || entries.length > 40) return false;
  let scalarCount = 0;
  for (const [, v] of entries) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      scalarCount++;
    }
  }
  return scalarCount >= 2;
}

/**
 * Extracts structured in-memory row objects from React Fiber props for repeated card lists
 * (e.g. FlightList.props.flights or FlightCard.props.flight) so large card lists can be
 * summarized with exact numericStats/enumCounts and queried via `dataset_query` in <1ms.
 */
export function extractCardListFiberRows(cardEls: HTMLElement[]): {
  rawRows: Array<Record<string, unknown>>;
  columns: string[];
} | null {
  if (cardEls.length === 0) return null;

  // Strategy 1: Inspect the shared parent container's Fiber for an array prop of plain objects
  const parentEl = cardEls[0]!.parentElement;
  if (parentEl) {
    let cur = getFiberFromElement(parentEl);
    let depth = 0;
    while (cur && depth < 10) {
      depth++;
      const props = cur.memoizedProps;
      if (props && typeof props === "object") {
        for (const [key, val] of Object.entries(props)) {
          if (key === "children") continue;
          if (Array.isArray(val) && val.length >= cardEls.length && isScalarRecord(val[0])) {
            const rawRows = val.filter(isScalarRecord);
            if (rawRows.length >= cardEls.length) {
              const columns = Object.keys(rawRows[0]!).filter((k) => {
                const v = rawRows[0]![k];
                return typeof v === "string" || typeof v === "number" || typeof v === "boolean";
              });
              return { rawRows, columns };
            }
          }
        }
      }
      cur = cur.return;
    }
  }

  // Strategy 2: Inspect each individual card's owner Fiber for a scalar-record item prop (e.g. props.flight / props.item)
  const extracted: Array<Record<string, unknown>> = [];
  for (const card of cardEls) {
    let cur = getFiberFromElement(card);
    let depth = 0;
    let found: Record<string, unknown> | null = null;
    while (cur && depth < 6) {
      depth++;
      const props = cur.memoizedProps;
      if (props && typeof props === "object") {
        for (const [key, val] of Object.entries(props)) {
          if (key === "children" || key === "style") continue;
          if (isScalarRecord(val)) {
            found = val;
            break;
          }
        }
        if (found) break;
      }
      cur = cur.return;
    }
    if (found) extracted.push(found);
  }

  if (extracted.length >= Math.max(1, Math.floor(cardEls.length * 0.7))) {
    const columns = Object.keys(extracted[0]!).filter((k) => {
      const v = extracted[0]![k];
      return typeof v === "string" || typeof v === "number" || typeof v === "boolean";
    });
    return { rawRows: extracted, columns };
  }

  return null;
}

/**
 * Inspects Fiber ancestors of a non-native combobox (Ant Design <Select>, Radix <Select>, shadcn Select)
 * to recover all closed Portal options and exact JS value directly from Fiber memoizedProps!
 */
export function inspectCustomSelectFiber(triggerEl: HTMLElement): CustomSelectBinding | null {
  let cur = getFiberFromElement(triggerEl);
  let depth = 0;

  while (cur && depth < 18) {
    depth++;
    const props = cur.memoizedProps;
    if (props && typeof props === "object") {
      // 1. Ant Design / Arco Design / rc-select style: props.options = [{ value, label }, ...] or ['a', 'b']
      if (Array.isArray(props.options) && props.options.length > 0) {
        const first = props.options[0];
        const isPrimitiveArr = typeof first === "string" || typeof first === "number";
        const isObjArr =
          Boolean(first) &&
          typeof first === "object" &&
          ("value" in (first as Record<string, unknown>) ||
            "options" in (first as Record<string, unknown>));
        if (isPrimitiveArr || isObjArr) {
          const flatOpts: SelectOptionIR[] = [];
          const rawValueMap = new Map<string, unknown>();
          const collectAntOpts = (arr: unknown[]) => {
            for (const item of arr) {
              if (typeof item === "string" || typeof item === "number") {
                const v = String(item);
                flatOpts.push({ value: v, label: v });
                rawValueMap.set(v, item);
                continue;
              }
              if (!item || typeof item !== "object") continue;
              const o = item as Record<string, unknown>;
              if (Array.isArray(o.options)) {
                collectAntOpts(o.options);
              } else if (o.value !== undefined) {
                const v = String(o.value);
                const l = cleanText(o.label) || v;
                flatOpts.push({ value: v, label: l });
                rawValueMap.set(v, o.value);
              }
            }
          };
          collectAntOpts(props.options);

          const multiple =
            props.mode === "multiple" || props.mode === "tags" || Array.isArray(props.value);
          const selectedSet = new Set<string>(
            Array.isArray(props.value)
              ? props.value.map((x) => String(x))
              : props.value !== undefined && props.value !== null
                ? [String(props.value)]
                : [],
          );
          const curVal = [...selectedSet].join(",");
          for (const opt of flatOpts) {
            if (selectedSet.has(opt.value)) opt.selected = true;
          }

          return {
            value: curVal,
            options: flatOpts,
            rawValueMap,
            ...(multiple ? { multiple: true } : {}),
            ...(typeof props.onChange === "function"
              ? { onChange: props.onChange as (v: unknown, o?: unknown) => void }
              : {}),
            ...(props.disabled === true ? { disabled: true } : {}),
            adapterKind: "antd-select",
          };
        }
      }

      // 2. Radix UI / Compound JSX style: <Select.Root value={...} onValueChange={...}>{children}</Select.Root>
      if (
        (typeof props.onValueChange === "function" || typeof props.onChange === "function") &&
        props.children !== undefined
      ) {
        const extracted: SelectOptionIR[] = [];
        extractOptionsFromReactElements(props.children, extracted, new Set());
        if (extracted.length > 0) {
          const curVal =
            props.value !== undefined && props.value !== null
              ? String(props.value)
              : props.defaultValue !== undefined
                ? String(props.defaultValue)
                : "";
          for (const opt of extracted) {
            if (opt.value === curVal) opt.selected = true;
          }
          const fn = (props.onValueChange ?? props.onChange) as (v: unknown) => void;
          return {
            value: curVal,
            options: extracted,
            onChange: fn,
            ...(props.disabled === true ? { disabled: true } : {}),
            adapterKind: typeof props.onValueChange === "function" ? "radix-select" : "antd-select",
          };
        }
      }
    }
    cur = cur.return;
  }

  return null;
}

export interface VirtualDatasetBinding {
  id: string;
  ownerComponent?: string;
  columns: Array<{ key: string; title: string }>;
  rawRows: Array<Record<string, unknown>>;
  rowKeyField: string;
  scrollContainer: HTMLElement | null;
  onRowAction?: (row: Record<string, unknown>) => void;
  onPageChange?: (page: number) => void;
  pageSize?: number;
}

/**
 * Walks the committed Fiber tree to discover rich data tables / virtual lists whose full
 * dataset (`dataSource` / `rows` / `items`) lives in React memory while only a slice is in the DOM!
 */
export function discoverFiberVirtualDatasets(
  rootFiber: ReactFiberLike | null,
  scopeRoot: Element,
): Map<Element, VirtualDatasetBinding> {
  const bindings = new Map<Element, VirtualDatasetBinding>();
  const seenRawArrays = new WeakSet<object>();
  if (!rootFiber) return bindings;

  function findFirstVisibleHostElement(fiber: ReactFiberLike): HTMLElement | null {
    const stack: ReactFiberLike[] = [];
    if (fiber.child) stack.push(fiber.child);
    let budget = 250;
    while (stack.length > 0 && budget-- > 0) {
      const n = stack.pop()!;
      if (n.stateNode instanceof HTMLElement && scopeRoot.contains(n.stateNode)) {
        if (isDomElementVisible(n.stateNode)) return n.stateNode;
      } else if (n.child) {
        stack.push(n.child);
      }
      if (n.sibling) stack.push(n.sibling);
    }
    return null;
  }

  function walk(fiber: ReactFiberLike | null) {
    if (!fiber) return;
    const props = fiber.memoizedProps;
    if (props && typeof props === "object") {
      // Match AntD <Table dataSource={...} columns={...} /> or VirtualTable <... rows/data={...} columns={...} />
      const rawData: unknown[] | false =
        (Array.isArray(props.dataSource) && (props.dataSource as unknown[])) ||
        (Array.isArray(props.rows) && (props.rows as unknown[])) ||
        (Array.isArray(props.items) && props.items.length > 20 && (props.items as unknown[])) ||
        (Array.isArray(props.data) && Boolean(props.columns) && (props.data as unknown[]));

      if (
        rawData &&
        rawData.length > 0 &&
        !seenRawArrays.has(rawData) &&
        typeof rawData[0] === "object" &&
        rawData[0] !== null &&
        !("series" in (rawData[0] as Record<string, unknown>))
      ) {
        seenRawArrays.add(rawData);
        const hostEl = findFirstVisibleHostElement(fiber);
        if (hostEl) {
          const tableOrContainer =
            hostEl.querySelector<HTMLElement>("table, [data-virtual-list], .ant-table, .arco-table") ?? hostEl;

          if (!bindings.has(tableOrContainer)) {
            const sample = rawData[0] as Record<string, unknown>;
            const rowKeyField =
              typeof props.rowKey === "string"
                ? props.rowKey
                : "id" in sample
                  ? "id"
                  : "key" in sample
                    ? "key"
                    : Object.keys(sample)[0] ?? "id";

            let columns: Array<{ key: string; title: string }> = [];
            if (Array.isArray(props.columns)) {
              for (const col of props.columns) {
                if (!col || typeof col !== "object") continue;
                const c = col as Record<string, unknown>;
                const key =
                  (typeof c.dataIndex === "string" && c.dataIndex) ||
                  (typeof c.accessorKey === "string" && c.accessorKey) ||
                  (typeof c.key === "string" && c.key) ||
                  "";
                const title = cleanText(c.title ?? c.header) || key;
                if (key) columns.push({ key, title });
              }
            }
            if (columns.length === 0) {
              columns = Object.keys(sample)
                .filter((k) => typeof sample[k] !== "function" && typeof sample[k] !== "object")
                .map((k) => ({ key: k, title: k }));
            }

            // Locate scrollable container for virtual-scroll jump-to-row!
            let scrollContainer: HTMLElement | null = null;
            const scrollCandidates = [
              tableOrContainer,
              ...Array.from(hostEl.querySelectorAll<HTMLElement>("div")),
            ];
            for (const cand of scrollCandidates) {
              const st = window.getComputedStyle(cand);
              if (
                (st.overflowY === "auto" || st.overflowY === "scroll") &&
                cand.scrollHeight > cand.clientHeight + 20
              ) {
                scrollContainer = cand;
                break;
              }
            }

            bindings.set(tableOrContainer, {
              id: `vds_${bindings.size + 1}`,
              columns,
              rawRows: rawData as Array<Record<string, unknown>>,
              rowKeyField,
              scrollContainer,
            });
          }
        }
      }
    }
    walk(fiber.child);
    walk(fiber.sibling);
  }

  walk(rootFiber);
  return bindings;
}

export interface ExtractedChartSummary {
  title?: string;
  xAxisLabels?: string[];
  series: Array<{
    name: string;
    type?: string;
    totalPoints: number;
    stats?: {
      min: number;
      minLabel?: string;
      max: number;
      maxLabel?: string;
      sum: number;
      avg: number;
      latest: number;
      latestLabel?: string;
    };
    data: Array<{ label?: string; value: unknown }>;
  }>;
}

function summarizeEChartsOption(opt: Record<string, unknown>): ExtractedChartSummary | null {
  if (!Array.isArray(opt.series) || opt.series.length === 0) return null;

  const titleObj = Array.isArray(opt.title) ? opt.title[0] : opt.title;
  const title =
    titleObj && typeof titleObj === "object"
      ? cleanText((titleObj as Record<string, unknown>).text)
      : undefined;

  const xAxisObj = Array.isArray(opt.xAxis) ? opt.xAxis[0] : opt.xAxis;
  const xAxisLabels =
    xAxisObj &&
    typeof xAxisObj === "object" &&
    Array.isArray((xAxisObj as Record<string, unknown>).data)
      ? ((xAxisObj as Record<string, unknown>).data as unknown[]).map((x) => String(x))
      : undefined;

  const series = opt.series
    .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
    .map((s, idx) => {
      const name = cleanText(s.name) || `series_${idx + 1}`;
      const type = typeof s.type === "string" ? s.type : undefined;
      const rawPoints = Array.isArray(s.data) ? s.data : [];

      const points = rawPoints.map((pt, i) => {
        const val =
          pt && typeof pt === "object" && "value" in (pt as Record<string, unknown>)
            ? (pt as Record<string, unknown>).value
            : pt;
        const ptName =
          pt && typeof pt === "object" && "name" in (pt as Record<string, unknown>)
            ? String((pt as Record<string, unknown>).name)
            : xAxisLabels?.[i];
        return {
          ...(ptName !== undefined ? { label: ptName } : {}),
          value: val,
        };
      });

      const numericEntries = points.filter((p) => typeof p.value === "number" && Number.isFinite(p.value)) as Array<{
        label?: string;
        value: number;
      }>;

      let stats: ExtractedChartSummary["series"][number]["stats"] | undefined;
      if (numericEntries.length > 0) {
        let minEntry = numericEntries[0]!;
        let maxEntry = numericEntries[0]!;
        let sum = 0;
        for (const e of numericEntries) {
          sum += e.value;
          if (e.value < minEntry.value) minEntry = e;
          if (e.value > maxEntry.value) maxEntry = e;
        }
        const latestEntry = numericEntries[numericEntries.length - 1]!;
        stats = {
          min: Number(minEntry.value.toFixed(4)),
          ...(minEntry.label ? { minLabel: minEntry.label } : {}),
          max: Number(maxEntry.value.toFixed(4)),
          ...(maxEntry.label ? { maxLabel: maxEntry.label } : {}),
          sum: Number(sum.toFixed(4)),
          avg: Number((sum / numericEntries.length).toFixed(4)),
          latest: Number(latestEntry.value.toFixed(4)),
          ...(latestEntry.label ? { latestLabel: latestEntry.label } : {}),
        };
      }

      return {
        name,
        ...(type ? { type } : {}),
        totalPoints: points.length,
        ...(stats ? { stats } : {}),
        // Inline up to 60 points directly so Agent sees exact numbers without pixels!
        data: points.slice(0, 60),
      };
    });

  return {
    ...(title ? { title } : {}),
    ...(xAxisLabels ? { xAxisLabels: xAxisLabels.slice(0, 60) } : {}),
    series,
  };
}

/**
 * Extracts exact pre-render chart datasets from both declarative (<Chart option={...} />)
 * AND imperative `useEffect(() => chart.setOption(option))` ECharts components via Fiber Props & Hooks!
 */
export function extractChartSummariesFromFiberTree(
  rootFiber: ReactFiberLike | null,
  scopeRoot: Element,
): Array<{ ownerHint?: string; summary: ExtractedChartSummary }> {
  const results: Array<{ ownerHint?: string; summary: ExtractedChartSummary }> = [];
  if (!rootFiber) return results;
  const seenOptions = new WeakSet<object>();

  function inspectCandidateObject(obj: unknown, ownerHint?: string) {
    if (!obj || typeof obj !== "object" || seenOptions.has(obj)) return;
    const rec = obj as Record<string, unknown>;
    if (Array.isArray(rec.series) && rec.series.length > 0) {
      seenOptions.add(obj);
      const summary = summarizeEChartsOption(rec);
      if (summary) results.push({ ...(ownerHint ? { ownerHint } : {}), summary });
    }
  }

  function walk(fiber: ReactFiberLike | null) {
    if (!fiber) return;
    if (fiber.stateNode instanceof Element && !scopeRoot.contains(fiber.stateNode)) {
      // Allow portals for modals, skip ignored sidebars
      if (fiber.stateNode.closest("[data-wa11y-ignore]")) {
        walk(fiber.sibling);
        return;
      }
    }

    const props = fiber.memoizedProps;
    if (props && typeof props === "object") {
      inspectCandidateObject(props.option);
      inspectCandidateObject(props.options);
      inspectCandidateObject(props.chartOption);
    }

    // Walk React Hooks linked list (useMemo / useState / useRef holding ECharts option!)
    let hook = fiber.memoizedState as { memoizedState?: unknown; next?: unknown } | null;
    let hookBudget = 30;
    while (hook && typeof hook === "object" && hookBudget-- > 0) {
      const hs = hook.memoizedState;
      // useMemo stores [value, deps]
      if (Array.isArray(hs) && hs.length === 2 && hs[0] && typeof hs[0] === "object") {
        inspectCandidateObject(hs[0]);
      } else if (hs && typeof hs === "object") {
        inspectCandidateObject(hs);
        if ("current" in (hs as Record<string, unknown>)) {
          inspectCandidateObject((hs as { current?: unknown }).current);
        }
      }
      hook = (hook.next as typeof hook) ?? null;
    }

    walk(fiber.child);
    walk(fiber.sibling);
  }

  walk(rootFiber);
  return results;
}
