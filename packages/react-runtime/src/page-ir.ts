import type {
  ActionIR,
  AgentMapManifest,
  ColumnStatsIR,
  FormFieldIR,
  FormIR,
  InfoSectionIR,
  MediaPointerIR,
  PageIR,
  SelectOptionIR,
  SidecarComponentMeta,
  TableIR,
  TableRowIR,
} from "@wa11y/protocol";
import {
  discoverFiberVirtualDatasets,
  extractCardListFiberRows,
  extractChartSummariesFromFiberTree,
  inspectCustomSelectFiber,
  inspectRangePickerFiber,
  inspectSliderFiber,
  type CustomRangePickerBinding,
  type CustomSelectBinding,
  type CustomSliderBinding,
  type VirtualDatasetBinding,
} from "./adapters.js";
import { InMemoryDatasetStore } from "./dataset-query.js";
import {
  collectMountedBusinessComponents,
  findCommittedRootFiber,
  findOwnerMetadataForElement,
  getFiberFromElement,
  isDomElementVisible,
  isIgnoredNode,
} from "./fiber-walker.js";

export interface RegisteredTarget {
  ref: string;
  element: HTMLElement;
  kind: "field" | "action";
  label: string;
  disabledReason?: string;
  danger?: boolean;
  customSelect?: CustomSelectBinding;
  customSlider?: CustomSliderBinding;
  customRangePicker?: CustomRangePickerBinding;
  isSwitch?: boolean;
}

export class SnapshotRefRegistry {
  snapshotVersion = 0;
  private targets = new Map<string, RegisteredTarget>();

  beginNextSnapshot(): number {
    this.snapshotVersion += 1;
    this.targets.clear();
    return this.snapshotVersion;
  }

  register(target: RegisteredTarget): void {
    this.targets.set(target.ref, target);
  }

  resolve(ref: string): RegisteredTarget | undefined {
    return this.targets.get(ref);
  }
}

function cleanText(raw: string | null | undefined): string {
  return (raw ?? "").replace(/\s+/g, " ").trim();
}

function isControlVisibleOrInsideDetails(el: Element): {
  included: boolean;
  collapsedInDetails: boolean;
} {
  if (!el.isConnected || isIgnoredNode(el) || el.closest("[inert]")) {
    return { included: false, collapsedInDetails: false };
  }
  const closedDetails = el.closest("details:not([open])");
  if (closedDetails) {
    if (!isDomElementVisible(closedDetails)) {
      return { included: false, collapsedInDetails: false };
    }
    let cur: Element | null = el;
    while (cur && cur !== closedDetails) {
      if ((cur as HTMLElement).hidden || cur.getAttribute("aria-hidden") === "true") {
        return { included: false, collapsedInDetails: false };
      }
      if ((cur as HTMLElement).style?.display === "none") {
        return { included: false, collapsedInDetails: false };
      }
      cur = cur.parentElement;
    }
    return { included: true, collapsedInDetails: true };
  }
  return { included: isDomElementVisible(el), collapsedInDetails: false };
}

function computeControlLabel(control: HTMLElement): string {
  const ariaLabel =
    cleanText(control.getAttribute("aria-label")) ||
    cleanText(control.querySelector("[aria-label]")?.getAttribute("aria-label"));
  if (ariaLabel) return ariaLabel;

  const ariaLabelledBy =
    control.getAttribute("aria-labelledby") ||
    control.querySelector("[aria-labelledby]")?.getAttribute("aria-labelledby");
  if (ariaLabelledBy) {
    const labelText = ariaLabelledBy
      .split(/\s+/)
      .map((id) => cleanText(document.getElementById(id)?.textContent))
      .filter(Boolean)
      .join(" ");
    if (labelText) return labelText;
  }

  if (control.id) {
    const explicitLabel = document.querySelector(`label[for="${CSS.escape(control.id)}"]`);
    if (explicitLabel) {
      const t = cleanText(explicitLabel.textContent);
      if (t) return t;
    }
  }

  // Ant Design / Arco Design Form.Item label lookup
  const uiFormItem = control.closest(".ant-form-item, .arco-form-item");
  if (uiFormItem) {
    const uiLabel = uiFormItem.querySelector(
      ".ant-form-item-label label, .arco-form-item-label-col label, .arco-form-label-item label",
    );
    if (uiLabel) {
      const t = cleanText(uiLabel.textContent);
      if (t) return t;
    }
  }

  const wrappingLabel = control.closest("label");
  if (wrappingLabel) {
    const clone = wrappingLabel.cloneNode(true) as HTMLElement;
    for (const nested of Array.from(
      clone.querySelectorAll("select, textarea, input, button, .ant-select"),
    )) {
      nested.remove();
    }
    const text = cleanText(clone.textContent);
    if (text) return text;
  }

  const placeholder =
    cleanText(control.getAttribute("placeholder")) ||
    cleanText(control.querySelector(".ant-select-selection-placeholder")?.textContent);
  if (placeholder) return placeholder;

  // Fallback for custom widgets (e.g. rc-slider / AntD Slider) nested under a titled group container
  const titledGroup = control.closest(".filter-group, .form-group, section");
  if (titledGroup) {
    const groupTitle = titledGroup.querySelector(":scope > h2, :scope > h3, :scope > h4, :scope > label");
    if (groupTitle && !groupTitle.querySelector("input, select, textarea")) {
      const t = cleanText(groupTitle.textContent);
      if (t) return t;
    }
  }

  return cleanText(control.getAttribute("name")) || control.tagName.toLowerCase();
}

function computeGroupHeading(control: HTMLElement, boundary: Element): string | undefined {
  const fieldset = control.closest("fieldset");
  if (fieldset && boundary.contains(fieldset)) {
    const legend = fieldset.querySelector(":scope > legend");
    if (legend) return cleanText(legend.textContent);
  }
  const details = control.closest("details");
  if (details && boundary.contains(details)) {
    const summary = details.querySelector(":scope > summary");
    if (summary) return cleanText(summary.textContent);
  }
  const groupContainer = control.closest(".filter-group, .form-group");
  if (groupContainer && boundary.contains(groupContainer)) {
    const heading = groupContainer.querySelector(":scope > h2, :scope > h3, :scope > h4, :scope > label");
    if (heading && !heading.querySelector("input, select, textarea")) {
      const t = cleanText(heading.textContent);
      if (t) return t;
    }
  }
  return undefined;
}

function matchDisabledReason(
  label: string,
  ancestors: SidecarComponentMeta[],
): string | undefined {
  for (const meta of ancestors) {
    if (!meta.disabledRules || meta.disabledRules.length === 0) continue;
    const exact = meta.disabledRules.find(
      (r) => r.controlHint && label.includes(r.controlHint),
    );
    if (exact) return exact.expr;
    if (meta.disabledRules.length === 1) return meta.disabledRules[0]!.expr;
  }
  return undefined;
}

/**
 * Searches document.body (including AntD & Radix Portals mounted outside #root!)
 * while ignoring [data-wa11y-ignore] host panels.
 */
function findActiveModalRoot(): HTMLElement | null {
  const candidates = Array.from(
    document.body.querySelectorAll<HTMLElement>(
      'dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"], .ant-modal-content, .ant-drawer-content, .arco-modal, .arco-drawer-content',
    ),
  );
  for (let i = candidates.length - 1; i >= 0; i--) {
    const el = candidates[i]!;
    if (!isIgnoredNode(el) && isDomElementVisible(el)) {
      return el;
    }
  }
  return null;
}

function computeRawDatasetStats(rawRows: Array<Record<string, unknown>>, colKeys: string[]): {
  numericStats?: Record<string, ColumnStatsIR>;
  enumCounts?: Record<string, Record<string, number>>;
} {
  const numericStats: Record<string, ColumnStatsIR> = {};
  const enumCounts: Record<string, Record<string, number>> = {};

  for (const col of colKeys) {
    let numCount = 0;
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    const distinct = new Map<string, number>();

    for (let i = 0; i < rawRows.length; i++) {
      const val = rawRows[i]?.[col];
      if (typeof val === "number" && Number.isFinite(val)) {
        numCount++;
        if (val < min) min = val;
        if (val > max) max = val;
        sum += val;
      } else if (typeof val === "string" && distinct.size <= 12) {
        distinct.set(val, (distinct.get(val) ?? 0) + 1);
      }
    }

    if (numCount > 0 && numCount >= rawRows.length * 0.5) {
      numericStats[col] = {
        min: Number(min.toFixed(2)),
        max: Number(max.toFixed(2)),
        sum: Number(sum.toFixed(2)),
      };
    } else if (distinct.size >= 2 && distinct.size <= 10) {
      enumCounts[col] = Object.fromEntries(distinct.entries());
    }
  }

  return {
    ...(Object.keys(numericStats).length > 0 ? { numericStats } : {}),
    ...(Object.keys(enumCounts).length > 0 ? { enumCounts } : {}),
  };
}

function readControlField(
  control: HTMLElement,
  sharedOptions: Record<string, SelectOptionIR[]>,
): {
  targetElement: HTMLElement;
  kind: FormFieldIR["kind"];
  adapter?: FormFieldIR["adapter"];
  value: string | number | boolean | number[];
  min?: number;
  max?: number;
  options?: SelectOptionIR[];
  optionsRef?: string;
  customSelect?: CustomSelectBinding;
  customSlider?: CustomSliderBinding;
  customRangePicker?: CustomRangePickerBinding;
  isSwitch?: boolean;
} | null {
  // 0a. Date Range Picker (Arco / AntD)
  const rangePickerRoot = control.closest<HTMLElement>(".arco-picker-range, .ant-picker-range");
  if (rangePickerRoot) {
    const binding = inspectRangePickerFiber(rangePickerRoot);
    if (binding) {
      return {
        targetElement: binding.containerEl,
        kind: "date",
        value: binding.value.join(" ~ "),
        customRangePicker: binding,
      };
    }
  }

  // 0. Custom Slider (rc-slider, AntD Slider, Radix Slider, MUI Slider)
  if (control.getAttribute("role") === "slider") {
    const binding = inspectSliderFiber(control);
    if (binding) {
      return {
        targetElement: binding.containerEl,
        kind: "slider",
        adapter: "slider",
        value: binding.value,
        min: binding.min,
        max: binding.max,
        customSlider: binding,
      };
    }
  }

  // 1. Switch button: AntD <Switch>, Radix <Switch>
  if (control.getAttribute("role") === "switch") {
    const checked = control.getAttribute("aria-checked") === "true";
    return {
      targetElement: control,
      kind: "checkbox",
      adapter: "switch",
      value: checked,
      isSwitch: true,
    };
  }

  // 2. Non-native Combobox / Select (AntD <Select>, Arco <Select>, Radix <Select.Trigger>)
  const uiSelectRoot = control.closest<HTMLElement>(".ant-select, .arco-select");
  if (control.getAttribute("role") === "combobox" || uiSelectRoot) {
    const selectHost = uiSelectRoot ?? control;
    const binding = inspectCustomSelectFiber(selectHost) ?? inspectCustomSelectFiber(control);
    if (binding) {
      return {
        targetElement: selectHost,
        kind: "select",
        adapter: binding.adapterKind === "radix-select" ? "radix-select" : "antd-select",
        value: binding.value,
        options: binding.options,
        customSelect: binding,
      };
    }
  }

  const fiber = getFiberFromElement(control);
  const props = fiber?.memoizedProps ?? {};

  // 3. Native <select>
  if (control instanceof HTMLSelectElement) {
    const currentVal =
      props.value !== undefined && props.value !== null
        ? String(props.value)
        : control.value;
    const options: SelectOptionIR[] = Array.from(control.options).map((opt) => ({
      value: opt.value,
      label: cleanText(opt.textContent),
      ...(opt.value === currentVal ? { selected: true } : {}),
    }));
    return { targetElement: control, kind: "select", value: currentVal, options };
  }

  // 4. Native <textarea>
  if (control instanceof HTMLTextAreaElement) {
    const val = typeof props.value === "string" ? props.value : control.value;
    return { targetElement: control, kind: "textarea", value: val };
  }

  // 5. Native <input>
  if (control instanceof HTMLInputElement) {
    const type = (control.type || "text").toLowerCase();
    if (type === "hidden") return null;
    if (type === "checkbox" || type === "radio") {
      const checked =
        typeof props.checked === "boolean" ? props.checked : control.checked;
      return {
        targetElement: control,
        kind: type === "radio" ? "radio" : "checkbox",
        value: checked,
      };
    }
    if (type === "number") {
      const raw =
        typeof props.value === "number"
          ? props.value
          : control.value === ""
            ? ""
            : Number(control.value);
      return { targetElement: control, kind: "number", value: raw };
    }
    const val =
      props.value !== undefined && props.value !== null
        ? String(props.value)
        : control.value;
    let optionsRef: string | undefined;
    if (control.list && control.list.options.length > 0) {
      const listId = control.list.id || control.getAttribute("list") || "datalist";
      if (!sharedOptions[listId]) {
        sharedOptions[listId] = Array.from(control.list.options)
          .slice(0, 40)
          .map((opt) => ({
            value: opt.value,
            label: cleanText(opt.textContent) || opt.value,
          }));
      }
      optionsRef = listId;
    }
    return {
      targetElement: control,
      kind: type === "tel" ? "tel" : type === "date" ? "date" : "text",
      value: val,
      ...(optionsRef ? { optionsRef } : {}),
    };
  }

  return null;
}

function buildActionIR(
  el: HTMLElement,
  ref: string,
  manifest: AgentMapManifest | null | undefined,
  registry: SnapshotRefRegistry,
  extraRowKey?: string,
): ActionIR | null {
  const label =
    cleanText(el.getAttribute("aria-label")) ||
    cleanText(el.textContent) ||
    cleanText(el.getAttribute("title"));
  if (!label) return null;

  const owner = findOwnerMetadataForElement(el, manifest);
  const isLink = el instanceof HTMLAnchorElement;
  const isSubmit =
    el instanceof HTMLButtonElement &&
    (el.type === "submit" || (!el.getAttribute("type") && Boolean(el.closest("form"))));
  const disabled =
    (el as HTMLButtonElement).disabled === true ||
    el.getAttribute("aria-disabled") === "true";

  const fiber = getFiberFromElement(el);
  const fProps = fiber?.memoizedProps as Record<string, unknown> | undefined;
  const danger =
    el.classList.contains("arco-btn-status-danger") ||
    el.classList.contains("ant-btn-dangerous") ||
    el.getAttribute("data-danger") === "true" ||
    fProps?.status === "danger" ||
    fProps?.danger === true ||
    Boolean(el.closest(".arco-modal, .ant-modal-content") && /确认删除|永久删除|彻底删除/.test(label));

  const disabledBecause = disabled
    ? matchDisabledReason(label, owner.allAncestorMetas)
    : undefined;

  const isSelected =
    el.classList.contains("selected") ||
    el.getAttribute("aria-pressed") === "true" ||
    el.getAttribute("aria-selected") === "true" ||
    el.getAttribute("aria-current") === "page";

  let group: string | undefined;
  const fieldset = el.closest("fieldset");
  if (fieldset) {
    group = cleanText(fieldset.querySelector(":scope > legend")?.textContent) || undefined;
  } else {
    const nav = el.closest("nav[aria-label]");
    if (nav) group = cleanText(nav.getAttribute("aria-label")) || undefined;
  }

  let to: string | undefined;
  if (isLink) {
    const href = el.getAttribute("href");
    if (href) to = href;
  }

  registry.register({
    ref,
    element: el,
    kind: "action",
    label,
    ...(disabledBecause ? { disabledReason: disabledBecause } : {}),
    ...(danger ? { danger: true } : {}),
  });

  return {
    ref,
    kind: isLink ? "link" : isSubmit ? "submit" : "button",
    label,
    ...(to ? { to } : {}),
    ...(group ? { group } : {}),
    ...(isSelected ? { selected: true } : {}),
    ...(disabled ? { disabled: true } : {}),
    ...(disabledBecause ? { disabledBecause } : {}),
    ...(danger ? { danger: true } : {}),
    ...(owner.ownerComponent ? { ownerComponent: owner.ownerComponent } : {}),
    ...(extraRowKey ?? owner.nearestKey ? { rowKey: extraRowKey ?? owner.nearestKey } : {}),
  };
}

const MAX_INLINE_TABLE_ROWS = 15;

export function collectPageIR(options: {
  manifest?: AgentMapManifest | null;
  registry: SnapshotRefRegistry;
  datasets: InMemoryDatasetStore;
  scopeRoot?: Element;
}): PageIR {
  const { manifest, registry, datasets } = options;
  const scopeRoot = options.scopeRoot ?? document.body;
  const snapshotVersion = registry.beginNextSnapshot();
  datasets.clear();

  let nextFieldSeq = 1;
  let nextActionSeq = 1;
  let nextTableSeq = 1;
  let nextFormSeq = 1;

  const rootFiber = findCommittedRootFiber(scopeRoot);
  const { mountedComponents } = collectMountedBusinessComponents(manifest, scopeRoot);

  // Detect active loading indicator via live rendered status/busy DOM nodes
  const statusEls = Array.from(
    scopeRoot.querySelectorAll<HTMLElement>('[role="status"], [aria-busy="true"], .loading, .ant-spin-spinning'),
  ).filter((el) => isDomElementVisible(el));
  const isLoading = statusEls.some(
    (el) =>
      el.getAttribute("aria-busy") === "true" ||
      el.classList.contains("loading") ||
      el.classList.contains("ant-spin-spinning") ||
      /加载|loading|请稍候/i.test(el.textContent ?? ""),
  );

  // Detect active modal/drawer (including document.body Portals!)
  const modalRoot = findActiveModalRoot();
  const interactiveScope: Element = modalRoot ?? scopeRoot;

  let activeModal: PageIR["page"]["activeModal"] | undefined;
  if (modalRoot) {
    const modalHeading =
      cleanText(
        modalRoot.querySelector(
          "h1, h2, h3, .ant-modal-title, .ant-drawer-title, [id*='title']",
        )?.textContent,
      ) ||
      cleanText(modalRoot.getAttribute("aria-label")) ||
      "Dialog";
    const modalOwner = findOwnerMetadataForElement(modalRoot, manifest);
    activeModal = {
      title: modalHeading,
      ...(modalOwner.ownerComponent ? { ownerComponent: modalOwner.ownerComponent } : {}),
    };
  }

  // Collect visible alerts / AntD & Arco message toasts / validation errors (including Portals)
  const alerts = Array.from(
    document.body.querySelectorAll<HTMLElement>(
      '[role="alert"], .error, .toast-error, .ant-message-notice-content, .ant-form-item-explain-error, .arco-message, .arco-form-item-message',
    ),
  )
    .filter((el) => !isIgnoredNode(el) && isDomElementVisible(el))
    .map((el) => cleanText(el.textContent))
    .filter(Boolean);

  const headings = Array.from(
    interactiveScope.querySelectorAll<HTMLElement>("h1, h2, .ant-modal-title, .ant-drawer-title, .arco-modal-title, .arco-drawer-title"),
  )
    .filter((el) => isDomElementVisible(el))
    .map((el) => cleanText(el.textContent))
    .filter(Boolean);

  const consumedElements = new WeakSet<Element>();
  const sharedOptions: Record<string, SelectOptionIR[]> = {};

  function extractFieldsFromContainer(container: Element): FormFieldIR[] {
    const controls = Array.from(
      container.querySelectorAll<HTMLElement>(
        'input, select, textarea, [role="combobox"], .arco-select, .ant-select, .arco-picker-range, .ant-picker-range, button[role="switch"], [role="slider"]',
      ),
    );
    const fields: FormFieldIR[] = [];

    for (const ctrl of controls) {
      if (consumedElements.has(ctrl)) continue;
      // Avoid extracting inner controls inside table rows as standalone form fields unless inside a form
      if (!container.matches("form") && ctrl.closest("table tbody")) continue;

      const vis = isControlVisibleOrInsideDetails(ctrl);
      if (!vis.included) continue;

      const parsed = readControlField(ctrl, sharedOptions);
      if (!parsed) continue;
      if (consumedElements.has(parsed.targetElement)) continue;

      consumedElements.add(ctrl);
      consumedElements.add(parsed.targetElement);
      // Mark all inner inputs/buttons/slider handles inside custom widget root consumed so they aren't double-listed
      for (const sub of Array.from(
        parsed.targetElement.querySelectorAll('input, button, [role="slider"]'),
      )) {
        consumedElements.add(sub);
      }

      const ref = `f${nextFieldSeq++}`;
      const label = computeControlLabel(parsed.targetElement) || computeControlLabel(ctrl);
      const group = computeGroupHeading(parsed.targetElement, container);
      const ctrlOwner = findOwnerMetadataForElement(parsed.targetElement, manifest);
      const disabled =
        parsed.customSelect?.disabled === true ||
        parsed.customSlider?.disabled === true ||
        parsed.customRangePicker?.disabled === true ||
        (ctrl as HTMLInputElement).disabled === true ||
        parsed.targetElement.getAttribute("aria-disabled") === "true";
      const required =
        (ctrl as HTMLInputElement).required === true ||
        parsed.targetElement.getAttribute("aria-required") === "true" ||
        Boolean(parsed.targetElement.closest(".ant-form-item, .arco-form-item")?.querySelector(".ant-form-item-required, .arco-form-item-symbol"));
      const pattern = ctrl.getAttribute("pattern") || undefined;
      const placeholder = ctrl.getAttribute("placeholder") || undefined;
      const fieldName = ctrl.getAttribute("name") || ctrlOwner.nearestKey || undefined;

      // Summarize large Select option lists (> 20 options, e.g. 120-item virtualized Select) via datasetHandle
      let inlineOptions = parsed.options;
      let optionsTotal: number | undefined;
      let optionsDatasetHandle: string | undefined;
      if (parsed.options && parsed.options.length > 20) {
        optionsTotal = parsed.options.length;
        optionsDatasetHandle = `ds_opts_${nextFieldSeq}`;
        datasets.register(optionsDatasetHandle, {
          columns: ["value", "label"],
          rows: [],
          rawRows: parsed.options.map((o) => ({ value: o.value, label: o.label })),
        });
        inlineOptions = parsed.options.slice(0, 5);
      }

      registry.register({
        ref,
        element: parsed.targetElement,
        kind: "field",
        label,
        ...(parsed.customSelect ? { customSelect: parsed.customSelect } : {}),
        ...(parsed.customSlider ? { customSlider: parsed.customSlider } : {}),
        ...(parsed.customRangePicker ? { customRangePicker: parsed.customRangePicker } : {}),
        ...(parsed.isSwitch ? { isSwitch: true } : {}),
      });

      fields.push({
        ref,
        label,
        ...(fieldName ? { name: fieldName } : {}),
        kind: parsed.kind,
        ...(parsed.adapter ? { adapter: parsed.adapter } : {}),
        value: parsed.value,
        ...(parsed.customSelect?.multiple ? { multiple: true } : {}),
        ...(parsed.min !== undefined ? { min: parsed.min } : {}),
        ...(parsed.max !== undefined ? { max: parsed.max } : {}),
        ...(required ? { required: true } : {}),
        ...(disabled ? { disabled: true } : {}),
        ...(pattern ? { pattern } : {}),
        ...(placeholder ? { placeholder } : {}),
        ...(group && group !== label ? { group } : {}),
        ...(vis.collapsedInDetails ? { collapsedInDetails: true } : {}),
        ...(inlineOptions ? { options: inlineOptions } : {}),
        ...(optionsTotal ? { optionsTotal } : {}),
        ...(optionsDatasetHandle ? { optionsDatasetHandle } : {}),
        ...(parsed.optionsRef ? { optionsRef: parsed.optionsRef } : {}),
      });
    }

    return fields;
  }

  // 1. Extract Forms
  const forms: FormIR[] = [];
  const formEls = Array.from(interactiveScope.querySelectorAll<HTMLFormElement>("form")).filter(
    (f) => isDomElementVisible(f),
  );

  for (const formEl of formEls) {
    consumedElements.add(formEl);
    const formOwner = findOwnerMetadataForElement(formEl, manifest);
    const fields = extractFieldsFromContainer(formEl);

    const formActionEls = Array.from(
      formEl.querySelectorAll<HTMLElement>("button, a[href]"),
    ).filter((el) => !consumedElements.has(el) && isDomElementVisible(el));

    const formActions: ActionIR[] = [];
    for (const actEl of formActionEls) {
      consumedElements.add(actEl);
      const act = buildActionIR(actEl, `a${nextActionSeq++}`, manifest, registry);
      if (act) formActions.push(act);
    }

    const formHeading = cleanText(formEl.querySelector("h1, h2, legend")?.textContent) || undefined;
    forms.push({
      id: `form_${nextFormSeq++}`,
      ...(formOwner.ownerComponent ? { ownerComponent: formOwner.ownerComponent } : {}),
      ...(formHeading ? { heading: formHeading } : {}),
      fields,
      actions: formActions,
    });
  }

  // 2. Extract Data Tables & Fiber Virtualized 5,000-Row Datasets!
  const tables: TableIR[] = [];
  if (!modalRoot) {
    const virtualBindings = discoverFiberVirtualDatasets(rootFiber, scopeRoot);
    const handledVirtualBindings = new Set<VirtualDatasetBinding>();

    const tableEls = Array.from(scopeRoot.querySelectorAll<HTMLTableElement>("table")).filter(
      (t) => isDomElementVisible(t),
    );

    for (const tableEl of tableEls) {
      consumedElements.add(tableEl);
      const tableOwner = findOwnerMetadataForElement(tableEl, manifest);

      // Check if this DOM <table> is backed by a full in-memory Fiber dataset (e.g. AntD Table / TanStack Virtual Table!)
      let matchedVds: VirtualDatasetBinding | undefined;
      for (const [hostEl, vds] of virtualBindings.entries()) {
        if (hostEl === tableEl || hostEl.contains(tableEl) || tableEl.contains(hostEl)) {
          matchedVds = vds;
          handledVirtualBindings.add(vds);
          break;
        }
      }

      const domHeaders = Array.from(tableEl.querySelectorAll("thead th"))
        .map((th) => cleanText(th.textContent))
        .filter(Boolean);
      const columns =
        domHeaders.length > 0
          ? domHeaders
          : matchedVds?.columns.map((c) => c.key) ?? [];

      const trEls = Array.from(tableEl.querySelectorAll("tbody tr")).filter(
        (tr) => isDomElementVisible(tr) && !tr.classList.contains("ant-table-measure-row"),
      );

      const domRows: TableRowIR[] = [];
      for (const tr of trEls) {
        const trOwner = findOwnerMetadataForElement(tr, manifest);
        const rowKey = tr.getAttribute("data-row-key") || trOwner.nearestKey;
        const tds = Array.from(tr.querySelectorAll("td"));
        const cells: Record<string, string> = {};
        tds.forEach((td, idx) => {
          const colName = columns[idx] ?? `col_${idx + 1}`;
          cells[colName] = cleanText(td.textContent);
        });

        const rowActionEls = Array.from(tr.querySelectorAll<HTMLElement>("a[href], button")).filter(
          (el) => isDomElementVisible(el),
        );
        const rowActions: ActionIR[] = [];
        const seenHrefs = new Set<string>();
        for (const actEl of rowActionEls) {
          consumedElements.add(actEl);
          if (actEl instanceof HTMLAnchorElement) {
            const href = actEl.getAttribute("href") ?? "";
            if (href && seenHrefs.has(href)) continue;
            if (href) seenHrefs.add(href);
          }
          const act = buildActionIR(actEl, `a${nextActionSeq++}`, manifest, registry, rowKey);
          if (act) rowActions.push(act);
        }

        domRows.push({
          ...(rowKey ? { key: rowKey } : {}),
          cells,
          actions: rowActions,
        });
      }

      const datasetHandle = `ds_table_${nextTableSeq}`;
      const rawRows = matchedVds?.rawRows;
      const totalRows = rawRows ? rawRows.length : domRows.length;
      const colKeys = matchedVds ? matchedVds.columns.map((c) => c.key) : columns;
      const stats = rawRows ? computeRawDatasetStats(rawRows, colKeys) : {};

      datasets.register(datasetHandle, {
        columns: colKeys,
        rows: domRows,
        ...(rawRows ? { rawRows } : {}),
        ...(matchedVds?.rowKeyField ? { rowKeyField: matchedVds.rowKeyField } : {}),
        ...(matchedVds?.scrollContainer ? { scrollContainer: matchedVds.scrollContainer } : {}),
      });

      tables.push({
        id: `table_${nextTableSeq++}`,
        ...(tableOwner.ownerComponent ? { ownerComponent: tableOwner.ownerComponent } : {}),
        datasetHandle,
        totalRows,
        renderedInDomRows: domRows.length,
        ...(totalRows > domRows.length ? { virtualized: true } : {}),
        columns: matchedVds ? matchedVds.columns.map((c) => `${c.key} (${c.title})`) : columns,
        ...stats,
        rows: domRows.slice(0, MAX_INLINE_TABLE_ROWS),
        ...(totalRows > MAX_INLINE_TABLE_ROWS ? { truncated: true } : {}),
      });
    }

    // Also handle div-based virtualized tables/lists (e.g. @tanstack/react-virtual div grids without <table>!)
    const seenTableRawRows = new WeakSet<object>();
    for (const vds of handledVirtualBindings) {
      if (vds.rawRows) seenTableRawRows.add(vds.rawRows);
    }
    for (const [hostEl, vds] of virtualBindings.entries()) {
      if (handledVirtualBindings.has(vds)) continue;
      if (vds.rawRows && seenTableRawRows.has(vds.rawRows)) continue;
      if (hostEl.querySelector("table") || hostEl.closest(".arco-table, .ant-table")) continue;
      seenTableRawRows.add(vds.rawRows);
      consumedElements.add(hostEl);
      const owner = findOwnerMetadataForElement(hostEl, manifest);
      const rowEls = Array.from(hostEl.querySelectorAll<HTMLElement>("[data-row-key], [role='row']")).filter(
        (r) => isDomElementVisible(r),
      );

      const domRows: TableRowIR[] = [];
      for (const rEl of rowEls) {
        const rOwner = findOwnerMetadataForElement(rEl, manifest);
        const rowKey = rEl.getAttribute("data-row-key") || rOwner.nearestKey;
        const rawMatch = rowKey
          ? vds.rawRows.find((item) => String(item[vds.rowKeyField]) === rowKey)
          : undefined;
        const cells: Record<string, string | number | boolean> = {};
        if (rawMatch) {
          for (const col of vds.columns) {
            const v = rawMatch[col.key];
            if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
              cells[col.key] = v;
            }
          }
        } else {
          cells.text = cleanText(rEl.textContent);
        }

        const rowActions: ActionIR[] = [];
        for (const actEl of Array.from(rEl.querySelectorAll<HTMLElement>("a[href], button"))) {
          if (!isDomElementVisible(actEl)) continue;
          consumedElements.add(actEl);
          const act = buildActionIR(actEl, `a${nextActionSeq++}`, manifest, registry, rowKey);
          if (act) rowActions.push(act);
        }
        domRows.push({ ...(rowKey ? { key: rowKey } : {}), cells, actions: rowActions });
      }

      const datasetHandle = `ds_table_${nextTableSeq}`;
      const colKeys = vds.columns.map((c) => c.key);
      const stats = computeRawDatasetStats(vds.rawRows, colKeys);

      datasets.register(datasetHandle, {
        columns: colKeys,
        rows: domRows,
        rawRows: vds.rawRows,
        rowKeyField: vds.rowKeyField,
        scrollContainer: vds.scrollContainer,
      });

      tables.push({
        id: `table_${nextTableSeq++}`,
        ...(owner.ownerComponent ? { ownerComponent: owner.ownerComponent } : {}),
        datasetHandle,
        totalRows: vds.rawRows.length,
        renderedInDomRows: domRows.length,
        virtualized: vds.rawRows.length > domRows.length,
        columns: vds.columns.map((c) => `${c.key} (${c.title})`),
        ...stats,
        rows: domRows.slice(0, MAX_INLINE_TABLE_ROWS),
        truncated: vds.rawRows.length > domRows.length,
      });
    }
  }

  // 3. Extract Structured Info Sections
  const sections: InfoSectionIR[] = [];
  const dlEls = Array.from(interactiveScope.querySelectorAll<HTMLDListElement>("dl")).filter((dl) =>
    isDomElementVisible(dl),
  );
  for (const dl of dlEls) {
    consumedElements.add(dl);
    const card = dl.closest("section, article, .card");
    const heading = card
      ? cleanText(card.querySelector("h1, h2, h3")?.textContent)
      : undefined;
    const owner = findOwnerMetadataForElement(card ?? dl, manifest);
    const kv: Record<string, string> = {};
    let currentTerm = "";
    for (const child of Array.from(dl.children)) {
      if (child.tagName === "DT") {
        currentTerm = cleanText(child.textContent);
      } else if (child.tagName === "DD" && currentTerm) {
        kv[currentTerm] = cleanText(child.textContent);
      }
    }
    if (Object.keys(kv).length > 0) {
      sections.push({
        ...(heading ? { heading } : {}),
        ...(owner.ownerComponent ? { ownerComponent: owner.ownerComponent } : {}),
        kv,
      });
    }
  }

  // Extract semantic <article> cards (e.g. product cards, cart line items) with scoped actions!
  const articleEls = Array.from(interactiveScope.querySelectorAll<HTMLElement>("article")).filter(
    (a) => isDomElementVisible(a) && !a.closest("table") && !a.querySelector("dl, table, form"),
  );
  for (const art of articleEls) {
    consumedElements.add(art);
    const owner = findOwnerMetadataForElement(art, manifest);
    const heading = cleanText(art.querySelector("h1, h2, h3, strong")?.textContent) || undefined;

    const artActionEls = Array.from(art.querySelectorAll<HTMLElement>("a[href], button")).filter(
      (el) => !consumedElements.has(el) && isDomElementVisible(el),
    );
    const artActions: ActionIR[] = [];
    for (const actEl of artActionEls) {
      consumedElements.add(actEl);
      const act = buildActionIR(actEl, `a${nextActionSeq++}`, manifest, registry, owner.nearestKey);
      if (act) artActions.push(act);
    }

    // Collect concise text lines inside article (excluding button labels already in actions)
    const clone = art.cloneNode(true) as HTMLElement;
    for (const btn of Array.from(clone.querySelectorAll("button"))) btn.remove();
    const rawText = cleanText(clone.textContent);

    sections.push({
      ...(owner.nearestKey ? { key: owner.nearestKey } : {}),
      ...(heading ? { heading } : {}),
      ...(owner.ownerComponent ? { ownerComponent: owner.ownerComponent } : {}),
      ...(rawText ? { lines: [rawText] } : {}),
      ...(artActions.length > 0 ? { actions: artActions } : {}),
    });
  }

  // Also extract div-based repeated keyed React card items (e.g. .flight-card, .product-card rendered via .map)
  // Large card lists (>= 8 items) are automatically summarized into a compact `tables` entry + in-memory `datasetHandle`
  // with numericStats/enumCounts and 5 inline samples, saving 60-80% tokens while keeping 100% queryability via dataset_query!
  const keyedCardEls = Array.from(
    interactiveScope.querySelectorAll<HTMLElement>('[class*="card"]'),
  ).filter(
    (el) =>
      !consumedElements.has(el) &&
      isDomElementVisible(el) &&
      !el.closest("table") &&
      !el.closest("article") &&
      !el.closest("form") &&
      !el.querySelector("dl, table, form, article, input, select, textarea, .arco-select, .ant-select"),
  );

  const cardsByParent = new Map<Element, HTMLElement[]>();
  for (const card of keyedCardEls) {
    const parent = card.parentElement ?? interactiveScope;
    const arr = cardsByParent.get(parent) ?? [];
    arr.push(card);
    cardsByParent.set(parent, arr);
  }

  for (const [parentEl, groupCards] of cardsByParent.entries()) {
    if (groupCards.length >= 8) {
      // Mark all cards & their inner buttons consumed so we never emit 68 redundant buttons into `actions`
      for (const card of groupCards) {
        consumedElements.add(card);
        for (const btn of Array.from(card.querySelectorAll("a[href], button"))) {
          consumedElements.add(btn);
        }
      }

      const fiberExtracted = extractCardListFiberRows(groupCards);
      const parentOwner = findOwnerMetadataForElement(parentEl as HTMLElement, manifest);
      const datasetHandle = `ds_list_${nextTableSeq}`;

      const MAX_INLINE_CARD_SAMPLES = 5;
      const sampleRows: TableRowIR[] = [];
      for (let idx = 0; idx < Math.min(groupCards.length, MAX_INLINE_CARD_SAMPLES); idx++) {
        const card = groupCards[idx]!;
        const cardOwner = findOwnerMetadataForElement(card, manifest);
        const cardActionEls = Array.from(card.querySelectorAll<HTMLElement>("a[href], button")).filter(
          (el) => isDomElementVisible(el),
        );
        const cardActions: ActionIR[] = [];
        for (const actEl of cardActionEls) {
          const act = buildActionIR(actEl, `a${nextActionSeq++}`, manifest, registry, cardOwner.nearestKey);
          if (act) cardActions.push(act);
        }

        const rawRow = fiberExtracted?.rawRows[idx];
        let cells: Record<string, string | number | boolean>;
        if (rawRow && fiberExtracted) {
          cells = {};
          for (const col of fiberExtracted.columns) {
            const v = rawRow[col];
            if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
              cells[col] = v;
            }
          }
        } else {
          const clone = card.cloneNode(true) as HTMLElement;
          for (const btn of Array.from(clone.querySelectorAll("button"))) btn.remove();
          cells = { summary: cleanText(clone.textContent) };
        }
        sampleRows.push({
          ...(cardOwner.nearestKey ? { key: cardOwner.nearestKey } : {}),
          cells,
          actions: cardActions,
        });
      }

      // Build fallback rawRows from DOM text if Fiber didn't expose object props
      const allRawRows =
        fiberExtracted?.rawRows ??
        groupCards.map((card, i) => {
          const clone = card.cloneNode(true) as HTMLElement;
          for (const btn of Array.from(clone.querySelectorAll("button"))) btn.remove();
          return { index: i, summary: cleanText(clone.textContent) };
        });
      const columns = fiberExtracted?.columns ?? ["index", "summary"];
      const stats = computeRawDatasetStats(allRawRows, columns);

      datasets.register(datasetHandle, {
        columns,
        rows: sampleRows,
        rawRows: allRawRows,
      });

      tables.push({
        id: `list_${nextTableSeq++}`,
        ...(parentOwner.ownerComponent ? { ownerComponent: parentOwner.ownerComponent } : {}),
        datasetHandle,
        totalRows: allRawRows.length,
        renderedInDomRows: groupCards.length,
        columns,
        ...stats,
        rows: sampleRows,
        truncated: allRawRows.length > sampleRows.length,
      });
      continue;
    }

    // Small card lists (< 8 items): keep inline in `sections` with direct action refs
    for (const card of groupCards) {
      consumedElements.add(card);
      const owner = findOwnerMetadataForElement(card, manifest);
      const cardActionEls = Array.from(card.querySelectorAll<HTMLElement>("a[href], button")).filter(
        (el) => !consumedElements.has(el) && isDomElementVisible(el),
      );
      const cardActions: ActionIR[] = [];
      for (const actEl of cardActionEls) {
        consumedElements.add(actEl);
        const act = buildActionIR(actEl, `a${nextActionSeq++}`, manifest, registry, owner.nearestKey);
        if (act) cardActions.push(act);
      }

      const clone = card.cloneNode(true) as HTMLElement;
      for (const btn of Array.from(clone.querySelectorAll("button"))) btn.remove();
      const rawText = cleanText(clone.textContent);
      if (rawText || cardActions.length > 0) {
        sections.push({
          ...(owner.nearestKey ? { key: owner.nearestKey } : {}),
          ...(owner.ownerComponent ? { ownerComponent: owner.ownerComponent } : {}),
          ...(rawText ? { lines: [rawText] } : {}),
          ...(cardActions.length > 0 ? { actions: cardActions } : {}),
        });
      }
    }
  }

  const standaloneCards = Array.from(
    interactiveScope.querySelectorAll<HTMLElement>(
      ".page-heading, .header, header, .applied-filters, .no-results-message, .arco-pagination-total-text, .arco-descriptions, section, aside, .empty-state, .empty, .loading, .payment-success, .ant-descriptions, .kpi-card",
    ),
  ).filter(
    (el) =>
      !consumedElements.has(el) &&
      isDomElementVisible(el) &&
      !el.querySelector("dl, table, form, article"),
  );

  for (const sec of standaloneCards) {
    const heading = cleanText(sec.querySelector("h1, h2, h3")?.textContent) || undefined;
    const lines = Array.from(
      sec.querySelectorAll("p, strong, small, .related-order, .ant-statistic, .product-stock, .product-detail-price, .quantity-control span"),
    )
      .filter((p) => isDomElementVisible(p) && !p.closest("button"))
      .map((p) => cleanText(p.textContent))
      .filter(Boolean);
    const dedupLines = [...new Set(lines.length > 0 ? lines : [cleanText(sec.textContent)].filter(Boolean))];
    if (dedupLines.length > 0) {
      const owner = findOwnerMetadataForElement(sec, manifest);
      sections.push({
        ...(heading ? { heading } : {}),
        ...(owner.ownerComponent ? { ownerComponent: owner.ownerComponent } : {}),
        lines: dedupLines.slice(0, 14),
      });
    }
  }

  // 4. Standalone Interactive Controls (outside <form>, e.g. AntD Modal / Filter toolbar!)
  const standaloneFields = extractFieldsFromContainer(interactiveScope);
  if (standaloneFields.length > 0) {
    const scopeOwner = findOwnerMetadataForElement(interactiveScope, manifest);
    forms.push({
      id: `form_controls_${nextFormSeq++}`,
      ...(scopeOwner.ownerComponent ? { ownerComponent: scopeOwner.ownerComponent } : {}),
      fields: standaloneFields,
      actions: [],
    });
  }

  // 5. Remaining Actions
  const actions: ActionIR[] = [];
  const actionCandidates = Array.from(
    interactiveScope.querySelectorAll<HTMLElement>(
      'a[href], button, [role="button"], [role="menuitem"], [role="tab"], .arco-tabs-header-title, .arco-menu-inline-header, .arco-pagination-item',
    ),
  );
  for (const el of actionCandidates) {
    if (consumedElements.has(el)) continue;
    if (el.closest("form") || el.closest("table tbody") || el.closest("[data-virtual-list]")) continue;
    if (!isDomElementVisible(el)) continue;
    const act = buildActionIR(el, `a${nextActionSeq++}`, manifest, registry);
    if (act) actions.push(act);
  }

  // 6. Media & ECharts Pre-Render Data Series Extraction
  const media: MediaPointerIR[] = [];
  if (!modalRoot) {
    const charts = extractChartSummariesFromFiberTree(rootFiber, scopeRoot);
    charts.forEach((c, idx) => {
      media.push({
        id: `chart_${idx + 1}`,
        role: "chart",
        ...(c.ownerHint ? { ownerComponent: c.ownerHint } : {}),
        chartData: c.summary,
      });
    });

    const semanticImgs = Array.from(scopeRoot.querySelectorAll<HTMLImageElement>("img[alt]")).filter(
      (img) => isDomElementVisible(img) && cleanText(img.alt).length > 0,
    );
    semanticImgs.slice(0, 10).forEach((img, idx) => {
      media.push({
        id: `img_${idx + 1}`,
        role: "image",
        alt: cleanText(img.alt),
        src: img.getAttribute("src") ?? undefined,
      });
    });
  }

  const knownRoutes = manifest?.routes?.map((r) =>
    r.component ? `${r.path} (${r.component})` : r.path,
  );

  return {
    snapshotVersion,
    page: {
      url: window.location.href,
      pathname: window.location.pathname,
      search: window.location.search,
      title: document.title,
      readiness: isLoading ? "loading" : "settled",
      mountedComponents,
      ...(activeModal ? { activeModal } : {}),
      ...(knownRoutes && knownRoutes.length > 0 ? { knownRoutes } : {}),
    },
    alerts,
    headings,
    sections,
    tables,
    forms,
    actions,
    ...(Object.keys(sharedOptions).length > 0 ? { sharedOptions } : {}),
    ...(media.length > 0 ? { media } : {}),
  };
}
