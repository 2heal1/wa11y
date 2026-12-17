import type { AgentMapManifest, SidecarComponentMeta } from "@wa11y/protocol";

export interface ReactFiberLike {
  tag: number;
  key: null | string;
  elementType: unknown;
  type: unknown;
  stateNode: unknown;
  return: ReactFiberLike | null;
  child: ReactFiberLike | null;
  sibling: ReactFiberLike | null;
  memoizedProps: Record<string, unknown> | null;
  memoizedState: unknown;
  lanes?: number;
}

export function getFiberFromElement(element: Element): ReactFiberLike | null {
  const keys = Object.keys(element);
  for (const k of keys) {
    if (k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")) {
      return ((element as unknown as Record<string, unknown>)[k] as ReactFiberLike) ?? null;
    }
  }
  return null;
}

export function findCommittedRootFiber(rootScope: Element = document.body): ReactFiberLike | null {
  // 1. Check root containers (__reactContainer$xxx or _reactRootContainer)
  const candidates: Element[] = [
    rootScope,
    ...Array.from(document.querySelectorAll("#root, #app, main, body > div")),
  ];
  for (const el of candidates) {
    const rec = el as unknown as Record<string, unknown>;
    for (const k of Object.keys(el)) {
      if (k.startsWith("__reactContainer$")) {
        const containerFiber = rec[k] as ReactFiberLike | undefined;
        // HostRoot Fiber's stateNode is FiberRootNode whose .current always points to committed tree
        const fiberRoot = containerFiber?.stateNode as { current?: ReactFiberLike } | undefined;
        if (fiberRoot?.current) return fiberRoot.current;
        if (containerFiber) return containerFiber;
      }
    }
    const legacyRoot = rec._reactRootContainer as
      | { _internalRoot?: { current?: ReactFiberLike } }
      | undefined;
    if (legacyRoot?._internalRoot?.current) {
      return legacyRoot._internalRoot.current;
    }
  }

  // 2. Fallback: find any rendered element with __reactFiber$ and climb to HostRoot (tag === 3)
  const walker = document.createTreeWalker(rootScope, NodeFilter.SHOW_ELEMENT);
  let node: Node | null = walker.currentNode;
  let checked = 0;
  while (node && checked < 300) {
    checked++;
    if (node instanceof Element) {
      let fiber = getFiberFromElement(node);
      if (fiber) {
        while (fiber.return) fiber = fiber.return;
        const fiberRoot = fiber.stateNode as { current?: ReactFiberLike } | undefined;
        return fiberRoot?.current ?? fiber;
      }
    }
    node = walker.nextNode();
  }
  return null;
}

export function extractAidFromType(typeObj: unknown): string | undefined {
  if (!typeObj || (typeof typeObj !== "function" && typeof typeObj !== "object")) {
    return undefined;
  }
  const rec = typeObj as Record<string, unknown>;
  if (typeof rec.__aid === "string") return rec.__aid;
  if (rec.type) {
    const inner = extractAidFromType(rec.type);
    if (inner) return inner;
  }
  if (rec.render) {
    const inner = extractAidFromType(rec.render);
    if (inner) return inner;
  }
  return undefined;
}

export function resolveFiberComponentInfo(
  fiber: ReactFiberLike,
  manifest?: AgentMapManifest | null,
): { name?: string; aid?: string; meta?: SidecarComponentMeta } {
  const aid = extractAidFromType(fiber.type) ?? extractAidFromType(fiber.elementType);
  if (aid && manifest?.components[aid]) {
    const meta = manifest.components[aid]!;
    return { name: meta.name, aid, meta };
  }

  const rawType = fiber.type as
    | ((...args: unknown[]) => unknown) & { displayName?: string; name?: string }
    | { displayName?: string; name?: string; render?: { displayName?: string; name?: string } }
    | string
    | null;
  if (typeof rawType === "function") {
    const fnName = rawType.displayName || rawType.name;
    if (fnName && fnName.length > 2 && /^[A-Z]/.test(fnName)) {
      return { name: fnName, ...(aid ? { aid } : {}) };
    }
  } else if (rawType && typeof rawType === "object") {
    const objName = rawType.displayName || rawType.render?.displayName || rawType.render?.name;
    if (objName && objName.length > 2 && /^[A-Z]/.test(objName)) {
      return { name: objName, ...(aid ? { aid } : {}) };
    }
  }

  return aid ? { aid } : {};
}

const ROUTER_PLUMBING_NAMES = new Set([
  "BrowserRouter",
  "MemoryRouter",
  "HashRouter",
  "Router",
  "Routes",
  "RenderedRoute",
  "Outlet",
  "Link",
  "NavLink",
  "Provider",
  "Context",
]);

export function findOwnerMetadataForElement(
  element: Element,
  manifest?: AgentMapManifest | null,
): {
  ownerComponent?: string;
  ownerMeta?: SidecarComponentMeta;
  allAncestorMetas: SidecarComponentMeta[];
  nearestKey?: string;
  fiber?: ReactFiberLike;
} {
  const startFiber = getFiberFromElement(element);
  if (!startFiber) return { allAncestorMetas: [] };

  let ownerComponent: string | undefined;
  let ownerMeta: SidecarComponentMeta | undefined;
  const allAncestorMetas: SidecarComponentMeta[] = [];
  let nearestKey: string | undefined;

  let cur: ReactFiberLike | null = startFiber;
  while (cur) {
    if (!nearestKey && typeof cur.key === "string" && cur.key.length > 0 && !cur.key.startsWith(".")) {
      nearestKey = cur.key;
    }
    const info = resolveFiberComponentInfo(cur, manifest);
    if (info.meta) {
      allAncestorMetas.push(info.meta);
    }
    if (!ownerComponent && info.name && !ROUTER_PLUMBING_NAMES.has(info.name)) {
      ownerComponent = info.name;
      ownerMeta = info.meta;
    }
    cur = cur.return;
  }

  return {
    ...(ownerComponent ? { ownerComponent } : {}),
    ...(ownerMeta ? { ownerMeta } : {}),
    allAncestorMetas,
    ...(nearestKey ? { nearestKey } : {}),
    fiber: startFiber,
  };
}

export function isIgnoredNode(el: Element | null): boolean {
  if (!el) return false;
  return Boolean(el.closest("[data-wa11y-ignore]"));
}

export function isDomElementVisible(el: Element): boolean {
  if (!el.isConnected) return false;
  if (isIgnoredNode(el)) return false;
  if (el.closest("[inert]")) return false;

  let cur: Element | null = el;
  while (cur && cur !== document.documentElement) {
    if ((cur as HTMLElement).hidden) return false;
    const ariaHidden = cur.getAttribute("aria-hidden");
    if (ariaHidden === "true") return false;
    const style = window.getComputedStyle(cur);
    if (style.display === "none" || style.visibility === "hidden") return false;
    cur = cur.parentElement;
  }
  return true;
}

export function collectMountedBusinessComponents(
  manifest?: AgentMapManifest | null,
  scopeRoot: Element = document.body,
): {
  mountedComponents: string[];
  hasLoadingComponent: boolean;
  chartPayloads: Array<{ ownerComponent: string; data: unknown }>;
} {
  const rootFiber = findCommittedRootFiber(scopeRoot);
  const seenNames = new Set<string>();
  const chartPayloads: Array<{ ownerComponent: string; data: unknown }> = [];
  let hasLoadingComponent = false;

  function hasVisibleHostDescendant(fiber: ReactFiberLike): boolean {
    const stack: ReactFiberLike[] = [];
    if (fiber.child) stack.push(fiber.child);
    let budget = 200;
    while (stack.length > 0 && budget-- > 0) {
      const node = stack.pop()!;
      if (node.stateNode instanceof Element) {
        if (isDomElementVisible(node.stateNode)) return true;
      } else if (node.child) {
        stack.push(node.child);
      }
      if (node.sibling) stack.push(node.sibling);
    }
    return false;
  }

  function walk(fiber: ReactFiberLike | null) {
    if (!fiber) return;
    if (fiber.stateNode instanceof Element && isIgnoredNode(fiber.stateNode)) {
      walk(fiber.sibling);
      return;
    }

    const info = resolveFiberComponentInfo(fiber, manifest);
    if (info.name && !ROUTER_PLUMBING_NAMES.has(info.name)) {
      if (hasVisibleHostDescendant(fiber)) {
        seenNames.add(info.name);
        if (/Loading|Spinner|Skeleton/i.test(info.name)) {
          hasLoadingComponent = true;
        }
        // Check if component props hold pre-render chart series/data
        const props = fiber.memoizedProps;
        if (props && typeof props === "object") {
          const opt = props.option as Record<string, unknown> | undefined;
          if (opt && Array.isArray(opt.series)) {
            chartPayloads.push({ ownerComponent: info.name, data: opt });
          } else if (/Chart|Graph|Plot/i.test(info.name) && Array.isArray(props.data)) {
            chartPayloads.push({ ownerComponent: info.name, data: props.data });
          }
        }
      }
    }

    walk(fiber.child);
    walk(fiber.sibling);
  }

  walk(rootFiber);
  return {
    mountedComponents: [...seenNames],
    hasLoadingComponent,
    chartPayloads,
  };
}
