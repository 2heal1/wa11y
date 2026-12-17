export interface PropSchemaMeta {
  type: string;
  optional?: boolean;
  doc?: string;
  enumValues?: string[];
}

export interface DisabledRuleMeta {
  controlHint?: string;
  expr: string;
}

export interface RouteMeta {
  path: string;
  component?: string;
}

export interface SidecarComponentMeta {
  aid: string;
  name: string;
  file: string;
  doc?: string;
  props?: Record<string, PropSchemaMeta>;
  stateVars?: string[];
  disabledRules?: DisabledRuleMeta[];
  links?: string[];
}

export interface AgentMapManifest {
  version: 1;
  generatedAt: string;
  routes: RouteMeta[];
  components: Record<string, SidecarComponentMeta>;
}

export interface SelectOptionIR {
  value: string;
  label: string;
  selected?: boolean;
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
  optionsTotal?: number;
  optionsDatasetHandle?: string;
  multiple?: boolean;
}

export interface ActionIR {
  ref: string;
  kind: "button" | "link" | "submit";
  label: string;
  to?: string;
  group?: string;
  selected?: boolean;
  disabled?: boolean;
  disabledBecause?: string;
  danger?: boolean;
  ownerComponent?: string;
  rowKey?: string;
}

export interface FormIR {
  id: string;
  ownerComponent?: string;
  heading?: string;
  fields: FormFieldIR[];
  actions: ActionIR[];
}

export interface TableRowIR {
  key?: string;
  cells: Record<string, string | number | boolean>;
  actions: ActionIR[];
}

export interface ColumnStatsIR {
  min: number;
  max: number;
  sum: number;
}

export interface TableIR {
  id: string;
  ownerComponent?: string;
  datasetHandle: string;
  totalRows: number;
  renderedInDomRows: number;
  virtualized?: boolean;
  columns: string[];
  numericStats?: Record<string, ColumnStatsIR>;
  enumCounts?: Record<string, Record<string, number>>;
  rows: TableRowIR[];
  truncated?: boolean;
}

export interface InfoSectionIR {
  key?: string;
  heading?: string;
  ownerComponent?: string;
  kv?: Record<string, string>;
  lines?: string[];
  actions?: ActionIR[];
}

export interface MediaPointerIR {
  id: string;
  role: "chart" | "image";
  ownerComponent?: string;
  alt?: string;
  src?: string;
  chartData?: unknown;
}

export interface PageIR {
  snapshotVersion: number;
  page: {
    url: string;
    pathname: string;
    search: string;
    title: string;
    readiness: "settled" | "loading";
    mountedComponents: string[];
    activeModal?: {
      title: string;
      ownerComponent?: string;
    };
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

export type ActionStep =
  | {
      op: "fill";
      ref: string;
      value: string | number | boolean | number[] | string[];
    }
  | {
      op: "click";
      ref: string;
    };

export interface ExecuteStepsInput {
  steps: ActionStep[];
}

export interface StepExecutionRecord {
  index: number;
  op: ActionStep["op"];
  ref: string;
  ok: boolean;
  detail?: string;
  error?: string;
}

export interface ActionReceipt {
  ok: boolean;
  urlBefore: string;
  urlAfter: string;
  navigated: boolean;
  settledMs: number;
  stepsRun: StepExecutionRecord[];
  alertsTriggered: string[];
  snapshot: PageIR;
}

export interface DatasetQueryInput {
  datasetHandle: string;
  containsText?: string;
  whereEquals?: Record<string, string | number | boolean>;
  whereRange?: Record<string, { min?: number; max?: number }>;
  /** Field name to sort by; prefix with "-" for descending order (e.g. "-amount") */
  sortBy?: string;
  limit?: number;
  offset?: number;
  /** Scroll the virtualized container so the top matched row mounts into the real DOM and return fresh PageIR */
  revealTopMatchInDom?: boolean;
}
