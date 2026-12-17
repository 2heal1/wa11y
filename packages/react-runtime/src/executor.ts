import type {
  ActionReceipt,
  ActionStep,
  AgentMapManifest,
  StepExecutionRecord,
} from "@wa11y/protocol";
import { inspectCustomSelectFiber, type CustomSelectBinding } from "./adapters.js";
import { InMemoryDatasetStore } from "./dataset-query.js";
import { isDomElementVisible, isIgnoredNode } from "./fiber-walker.js";
import { collectPageIR, SnapshotRefRegistry } from "./page-ir.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function flushReactCommit(): Promise<void> {
  await Promise.resolve();
  await Promise.race([
    new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
    sleep(20),
  ]);
  await sleep(5);
}

function setReactInputValue(
  el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  nextValue: string,
): void {
  const proto =
    el instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;

  const prevValue = el.value;
  const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
  if (descriptor?.set) {
    descriptor.set.call(el, nextValue);
  } else {
    el.value = nextValue;
  }

  const tracker = (el as unknown as { _valueTracker?: { setValue(v: string): void } })
    ._valueTracker;
  if (tracker) {
    tracker.setValue(prevValue);
  }

  el.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
  el.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
}

function parseBooleanValue(val: string | number | boolean | number[] | string[]): boolean {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val !== 0;
  if (Array.isArray(val)) return val.length > 0;
  const norm = val.trim().toLowerCase();
  if (["true", "1", "yes", "checked", "on"].includes(norm)) return true;
  if (["false", "0", "no", "unchecked", "off"].includes(norm)) return false;
  throw new Error(`Expected boolean true/false, received "${val}".`);
}

function parseSliderValue(
  raw: string | number | boolean | number[] | string[],
  min: number,
  max: number,
  isRange: boolean,
): number | number[] {
  const clamp = (n: number) => Math.max(min, Math.min(max, n));
  if (Array.isArray(raw)) {
    const nums = raw.map((x) => clamp(Number(x))).filter((n) => Number.isFinite(n));
    if (isRange && nums.length >= 2) return [Math.min(nums[0]!, nums[1]!), Math.max(nums[0]!, nums[1]!)];
    if (nums.length >= 1) return isRange ? [min, nums[0]!] : nums[0]!;
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return isRange ? [min, clamp(raw)] : clamp(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    const matches = trimmed.match(/-?\d+(\.\d+)?/g);
    if (matches && matches.length >= 2 && isRange) {
      const a = clamp(Number(matches[0]));
      const b = clamp(Number(matches[1]));
      return [Math.min(a, b), Math.max(a, b)];
    }
    if (matches && matches.length >= 1) {
      const n = clamp(Number(matches[0]));
      return isRange ? [min, n] : n;
    }
  }
  throw new Error(`Invalid slider value "${String(raw)}". Expected ${isRange ? "[min, max]" : "number"}.`);
}

function ensureDetailsExpanded(el: HTMLElement): void {
  const closedDetails = el.closest("details:not([open])") as HTMLDetailsElement | null;
  if (!closedDetails) return;
  const summary = closedDetails.querySelector(":scope > summary") as HTMLElement | null;
  if (summary) summary.click();
  if (!closedDetails.open) closedDetails.open = true;
}

async function selectCustomComboboxOption(
  hostEl: HTMLElement,
  binding: CustomSelectBinding,
  requestedRaw: string | number | boolean | number[] | string[],
  fieldLabel: string,
): Promise<string> {
  if (binding.disabled) {
    throw new Error(`Select "${fieldLabel}" is disabled.`);
  }

  const findMatch = (q: string) => {
    const trimmed = q.trim();
    return (
      binding.options.find((o) => o.value === trimmed) ??
      binding.options.find((o) => o.label === trimmed) ??
      binding.options.find((o) => o.label.includes(trimmed) && trimmed.length >= 2)
    );
  };

  // Multi-select or large virtualized select (>20 options): invoke controlled React onChange directly with raw typed values
  if (binding.multiple) {
    const reqList = Array.isArray(requestedRaw)
      ? requestedRaw.map((x) => String(x))
      : String(requestedRaw)
          .split(/[,，]+/)
          .map((s) => s.trim())
          .filter(Boolean);
    const matched = reqList.map((q) => {
      const m = findMatch(q);
      if (!m) {
        const validList = binding.options
          .slice(0, 20)
          .map((o) => `${o.value} (${o.label})`)
          .join(", ");
        throw new Error(`Option "${q}" not found in "${fieldLabel}". Valid options: ${validList}`);
      }
      return m;
    });
    const rawValues = matched.map((m) => binding.rawValueMap?.get(m.value) ?? m.value);
    const fn = inspectCustomSelectFiber(hostEl)?.onChange ?? binding.onChange;
    if (typeof fn === "function") {
      fn(rawValues, matched);
      await flushReactCommit();
      await sleep(25);
      return matched.map((m) => m.value).join(",");
    }
    throw new Error(`Cannot update multi-select "${fieldLabel}": missing onChange handler.`);
  }

  const requested = Array.isArray(requestedRaw)
    ? String(requestedRaw[0] ?? "").trim()
    : String(requestedRaw).trim();
  const match = findMatch(requested);

  if (!match) {
    const validList = binding.options
      .slice(0, 20)
      .map((o) => `${o.value} (${o.label})`)
      .join(", ");
    throw new Error(
      `Option "${requested}" not found in "${fieldLabel}". Valid options (showing first 20 of ${binding.options.length}): ${validList}`,
    );
  }

  const rawVal = binding.rawValueMap?.get(match.value) ?? match.value;

  // For virtualized/large selects (>20 options) or Arco selects, call controlled onChange directly to avoid off-screen virtualization misses
  if (binding.options.length > 20 || hostEl.classList.contains("arco-select")) {
    const fn = inspectCustomSelectFiber(hostEl)?.onChange ?? binding.onChange;
    if (typeof fn === "function") {
      fn(rawVal, match);
      await flushReactCommit();
      await sleep(20);
      return match.value;
    }
  }

  // Try real DOM Portal open + option interaction first (AntD rc-select & Radix Select)
  const clickableTrigger =
    hostEl.querySelector<HTMLElement>(".ant-select-selector, .arco-select-view, [role='combobox']") ?? hostEl;

  clickableTrigger.dispatchEvent(
    new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }),
  );
  clickableTrigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
  clickableTrigger.click();
  await flushReactCommit();
  await sleep(35);

  const portalOptions = Array.from(
    document.body.querySelectorAll<HTMLElement>(
      '[role="option"], .ant-select-item-option, .arco-select-option',
    ),
  ).filter((optEl) => !isIgnoredNode(optEl) && isDomElementVisible(optEl));

  const domOpt = portalOptions.find((optEl) => {
    const text = (optEl.textContent ?? "").replace(/\s+/g, " ").trim();
    const dataVal = optEl.getAttribute("data-value") || optEl.getAttribute("title");
    return dataVal === match.value || text === match.label || text === match.value;
  });

  if (domOpt) {
    domOpt.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }));
    domOpt.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    domOpt.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    domOpt.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerType: "mouse" }));
    domOpt.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
    domOpt.click();
    await flushReactCommit();
    await sleep(15);
  }

  // Verify controlled state updated (Radix Select guards fast synthetic pointerup within 50ms of open);
  // if still on previous value or option was virtualized off-screen, sync via verified controlled handler:
  const currentBinding = inspectCustomSelectFiber(hostEl);
  if (!domOpt || (currentBinding && currentBinding.value !== match.value)) {
    if (typeof (currentBinding?.onChange ?? binding.onChange) === "function") {
      (currentBinding?.onChange ?? binding.onChange)!(match.value, match);
      await flushReactCommit();
    } else if (!domOpt) {
      throw new Error(`Could not activate option "${match.label}" in custom select "${fieldLabel}".`);
    }
  }

  // Ensure any open Portal listbox (and Radix's aria-hidden lock on #root) is cleanly dismissed!
  const openListbox = document.body.querySelector<HTMLElement>(
    '[role="listbox"], [data-radix-popper-content-wrapper] [tabindex]',
  );
  if (openListbox && isDomElementVisible(openListbox)) {
    const escTarget = (document.activeElement as HTMLElement | null) ?? openListbox;
    escTarget.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true, cancelable: true }),
    );
    openListbox.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true, cancelable: true }),
    );
    await flushReactCommit();
    await sleep(20);
  }

  return match.value;
}

export async function revealVirtualRowInDom(
  scrollContainer: HTMLElement,
  targetIndex: number,
  totalRows: number,
): Promise<void> {
  if (totalRows <= 0) return;
  const maxScroll = Math.max(0, scrollContainer.scrollHeight - scrollContainer.clientHeight);
  const approxRowTop = (targetIndex / totalRows) * scrollContainer.scrollHeight;
  const nextTop = Math.min(
    maxScroll,
    Math.max(0, Math.round(approxRowTop - scrollContainer.clientHeight * 0.3)),
  );
  scrollContainer.scrollTop = nextTop;
  scrollContainer.dispatchEvent(new Event("scroll", { bubbles: true }));
  await flushReactCommit();
  await sleep(30);
}

function isPageCurrentlyLoading(scopeRoot: Element): boolean {
  const statusEls = Array.from(
    scopeRoot.querySelectorAll<HTMLElement>(
      '[role="status"], [aria-busy="true"], .loading, .ant-spin-spinning, .arco-spin-loading',
    ),
  ).filter((el) => isDomElementVisible(el));
  return statusEls.some(
    (el) =>
      el.getAttribute("aria-busy") === "true" ||
      el.classList.contains("loading") ||
      el.classList.contains("ant-spin-spinning") ||
      el.classList.contains("arco-spin-loading") ||
      /加载|loading|请稍候/i.test(el.textContent ?? ""),
  );
}

async function waitForSmartSettle(options: {
  urlBefore: string;
  scopeRoot: Element;
  maxWaitMs?: number;
}): Promise<number> {
  const started = performance.now();
  const maxWaitMs = options.maxWaitMs ?? 2500;
  let lastMutationAt = performance.now();

  const observer = new MutationObserver((records) => {
    for (const rec of records) {
      const targetEl =
        rec.target instanceof Element ? rec.target : rec.target.parentElement;
      if (!isIgnoredNode(targetEl)) {
        lastMutationAt = performance.now();
        break;
      }
    }
  });

  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });

  try {
    await flushReactCommit();

    while (performance.now() - started < maxWaitMs) {
      const now = performance.now();
      const loading = isPageCurrentlyLoading(options.scopeRoot);
      const urlChanged = window.location.href !== options.urlBefore;
      const quietWindow = urlChanged ? 65 : 40;

      if (!loading && now - lastMutationAt >= quietWindow) {
        break;
      }
      await sleep(30);
    }
  } finally {
    observer.disconnect();
  }

  return Math.round(performance.now() - started);
}

export type Wa11yAllowCallback = (step: {
  ref: string;
  label: string;
  op: ActionStep["op"];
  danger: boolean;
}) => boolean | string | Promise<boolean | string>;

export async function executeActionSteps(options: {
  steps: ActionStep[];
  registry: SnapshotRefRegistry;
  datasets: InMemoryDatasetStore;
  manifest?: AgentMapManifest | null;
  scopeRoot?: Element;
  allow?: Wa11yAllowCallback;
  failClosedOnDanger?: boolean;
}): Promise<ActionReceipt> {
  const { steps, registry, datasets, manifest, allow } = options;
  const failClosedOnDanger = options.failClosedOnDanger ?? true;
  const scopeRoot = options.scopeRoot ?? document.body;
  const urlBefore = window.location.href;
  const stepsRun: StepExecutionRecord[] = [];
  let allOk = true;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    const target = registry.resolve(step.ref);

    if (!target) {
      allOk = false;
      stepsRun.push({
        index: i,
        op: step.op,
        ref: step.ref,
        ok: false,
        error: `Target ref "${step.ref}" does not exist or expired. Use refs from the latest Page IR.`,
      });
      break;
    }

    const el = target.element;
    if (!el.isConnected) {
      allOk = false;
      stepsRun.push({
        index: i,
        op: step.op,
        ref: step.ref,
        ok: false,
        error: `Element for ref "${step.ref}" ("${target.label}") detached after an earlier step changed view.`,
      });
      break;
    }

    try {
      if (step.op === "fill") {
        ensureDetailsExpanded(el);
        await flushReactCommit();

        // 0a. Custom Date Range Picker (Arco / AntD)
        if (target.customRangePicker) {
          if (target.customRangePicker.disabled) {
            throw new Error(`Date range picker "${target.label}" (${step.ref}) is disabled.`);
          }
          const dates = Array.isArray(step.value)
            ? step.value.map((x) => String(x).trim())
            : String(step.value)
                .match(/\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2}:\d{2})?/g) ?? [];
          if (dates.length < 2) {
            throw new Error(
              `Expected two dates [start, end] for "${target.label}", e.g. ["2025-01-01", "2025-01-15"].`,
            );
          }
          const pair: [string, string] = [dates[0]!, dates[1]!];
          // Update inner inputs for immediate visual sync, then invoke React controlled onChange
          const inputs = Array.from(el.querySelectorAll<HTMLInputElement>("input"));
          if (inputs.length >= 2) {
            setReactInputValue(inputs[0]!, pair[0]);
            setReactInputValue(inputs[1]!, pair[1]);
          }
          target.customRangePicker.onChange(pair, pair);
          await flushReactCommit();
          await sleep(25);
          stepsRun.push({
            index: i,
            op: "fill",
            ref: step.ref,
            ok: true,
            detail: `${target.label} -> ${pair[0]} ~ ${pair[1]}`,
          });
          continue;
        }

        // 0. Custom Slider (rc-slider, AntD Slider, Radix Slider, MUI Slider)
        if (target.customSlider) {
          if (target.customSlider.disabled) {
            throw new Error(`Slider "${target.label}" (${step.ref}) is disabled.`);
          }
          const nextVal = parseSliderValue(
            step.value,
            target.customSlider.min,
            target.customSlider.max,
            target.customSlider.isRange,
          );
          target.customSlider.onChange(nextVal);
          await flushReactCommit();
          stepsRun.push({
            index: i,
            op: "fill",
            ref: step.ref,
            ok: true,
            detail: `${target.label} -> ${JSON.stringify(nextVal)}`,
          });
          continue;
        }

        // 1. Custom Non-Native Select (AntD <Select>, Arco <Select>, Radix <Select>)
        if (target.customSelect) {
          const appliedVal = await selectCustomComboboxOption(
            el,
            target.customSelect,
            step.value,
            target.label,
          );
          stepsRun.push({
            index: i,
            op: "fill",
            ref: step.ref,
            ok: true,
            detail: `${target.label} -> ${appliedVal}`,
          });
          continue;
        }

        // 2. Role="switch" (AntD <Switch>, Radix <Switch>)
        if (target.isSwitch || el.getAttribute("role") === "switch") {
          const desired = parseBooleanValue(step.value);
          const current = el.getAttribute("aria-checked") === "true";
          if (current !== desired) {
            el.focus();
            el.click();
          }
          await flushReactCommit();
          stepsRun.push({
            index: i,
            op: "fill",
            ref: step.ref,
            ok: true,
            detail: `${target.label} -> ${desired}`,
          });
          continue;
        }

        if ((el as HTMLInputElement).disabled || (el as HTMLInputElement).readOnly) {
          throw new Error(`Field "${target.label}" (${step.ref}) is disabled or read-only.`);
        }

        el.scrollIntoView({ block: "nearest" });

        if (
          el instanceof HTMLInputElement &&
          (el.type === "checkbox" || el.type === "radio")
        ) {
          const desired = parseBooleanValue(step.value);
          if (el.checked !== desired) {
            el.focus();
            el.click();
          }
          await flushReactCommit();
          stepsRun.push({
            index: i,
            op: "fill",
            ref: step.ref,
            ok: true,
            detail: `${target.label} -> ${el.checked}`,
          });
        } else if (el instanceof HTMLSelectElement) {
          const requested = String(step.value).trim();
          const opts = Array.from(el.options);
          const match =
            opts.find((o) => o.value === requested) ??
            opts.find((o) => (o.textContent ?? "").replace(/\s+/g, " ").trim() === requested);

          if (!match) {
            const validList = opts
              .filter((o) => o.value !== "")
              .map((o) => `${o.value} (${(o.textContent ?? "").trim()})`)
              .join(", ");
            throw new Error(
              `Option "${requested}" not found in select "${target.label}". Valid options: ${validList}`,
            );
          }

          el.focus();
          setReactInputValue(el, match.value);
          el.blur();
          await flushReactCommit();
          stepsRun.push({
            index: i,
            op: "fill",
            ref: step.ref,
            ok: true,
            detail: `${target.label} -> ${match.value}`,
          });
        } else if (
          el instanceof HTMLInputElement ||
          el instanceof HTMLTextAreaElement
        ) {
          el.focus();
          setReactInputValue(el, String(step.value));
          el.blur();
          await flushReactCommit();
          stepsRun.push({
            index: i,
            op: "fill",
            ref: step.ref,
            ok: true,
            detail: `${target.label} -> "${el.value}"`,
          });
        } else {
          throw new Error(`Element "${target.label}" (${step.ref}) is not an editable control.`);
        }
      } else if (step.op === "click") {
        ensureDetailsExpanded(el);
        await flushReactCommit();

        const isDisabled =
          (el as HTMLButtonElement).disabled === true ||
          el.getAttribute("aria-disabled") === "true";

        if (isDisabled) {
          const hint = target.disabledReason
            ? ` Precondition expression: ${target.disabledReason}`
            : "";
          throw new Error(
            `Control "${target.label}" (${step.ref}) is currently disabled.${hint}`,
          );
        }

        // Fail-closed guard for destructive actions (status="danger" / confirm delete buttons)
        if (target.danger) {
          if (allow) {
            const decision = await allow({
              ref: step.ref,
              label: target.label,
              op: "click",
              danger: true,
            });
            if (decision !== true) {
              const reason =
                typeof decision === "string" && decision.trim()
                  ? decision.trim()
                  : `Destructive action "${target.label}" was rejected and requires explicit human confirmation.`;
              throw new Error(reason);
            }
          } else if (failClosedOnDanger) {
            throw new Error(
              `Action blocked (fail-closed): destructive control "${target.label}" (${step.ref}) requires explicit human confirmation. Do NOT retry automatically; ask the user to confirm.`,
            );
          }
        }

        el.scrollIntoView({ block: "nearest" });
        const stepUrlBefore = window.location.href;
        el.focus();
        el.click();
        await flushReactCommit();

        stepsRun.push({
          index: i,
          op: "click",
          ref: step.ref,
          ok: true,
          detail: `Clicked "${target.label}"`,
        });

        if (window.location.href !== stepUrlBefore && i < steps.length - 1) {
          break;
        }
      }
    } catch (err) {
      allOk = false;
      stepsRun.push({
        index: i,
        op: step.op,
        ref: step.ref,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
      break;
    }
  }

  const settledMs = await waitForSmartSettle({
    urlBefore,
    scopeRoot,
  });

  const snapshot = collectPageIR({
    manifest,
    registry,
    datasets,
    scopeRoot,
  });

  return {
    ok: allOk,
    urlBefore,
    urlAfter: window.location.href,
    navigated: window.location.href !== urlBefore,
    settledMs,
    stepsRun,
    alertsTriggered: snapshot.alerts,
    snapshot,
  };
}
