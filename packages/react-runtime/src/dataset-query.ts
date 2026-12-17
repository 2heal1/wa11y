import type { DatasetQueryInput, PageIR, TableRowIR } from "@wa11y/protocol";

export interface StoredDataset {
  columns: string[];
  rows: TableRowIR[];
  rawRows?: Array<Record<string, unknown>>;
  rowKeyField?: string;
  scrollContainer?: HTMLElement | null;
}

export interface DatasetQueryResult {
  datasetHandle: string;
  totalInDataset: number;
  totalMatched: number;
  columns: string[];
  matchedNumericStats?: Record<string, { min: number; max: number; sum: number }>;
  rows: Array<Record<string, unknown> | TableRowIR>;
  revealedRowKey?: string;
  snapshot?: PageIR;
}

export class InMemoryDatasetStore {
  private readonly datasets = new Map<string, StoredDataset>();

  clear(): void {
    this.datasets.clear();
  }

  register(handle: string, dataset: StoredDataset): void {
    this.datasets.set(handle, dataset);
  }

  get(handle: string): StoredDataset | undefined {
    return this.datasets.get(handle);
  }

  executeLocalQuery(input: DatasetQueryInput): {
    ds: StoredDataset;
    totalMatched: number;
    matchedNumericStats?: Record<string, { min: number; max: number; sum: number }>;
    sliced: Array<{ record: Record<string, unknown> | TableRowIR; originalIndex: number; key?: string }>;
  } {
    const ds = this.datasets.get(input.datasetHandle);
    if (!ds) {
      throw new Error(
        `Dataset "${input.datasetHandle}" not found in current snapshot. Observe the page first.`,
      );
    }

    const needle = input.containsText?.trim().toLowerCase();
    const eqEntries = input.whereEquals ? Object.entries(input.whereEquals) : [];
    const rangeEntries = input.whereRange ? Object.entries(input.whereRange) : [];

    const sourceItems: Array<{
      record: Record<string, unknown> | TableRowIR;
      fields: Record<string, unknown>;
      originalIndex: number;
      key?: string;
    }> = ds.rawRows
      ? ds.rawRows.map((raw, idx) => ({
          record: raw,
          fields: raw,
          originalIndex: idx,
          key: ds.rowKeyField && raw[ds.rowKeyField] !== undefined ? String(raw[ds.rowKeyField]) : undefined,
        }))
      : ds.rows.map((row, idx) => ({
          record: row,
          fields: { ...(row.key ? { key: row.key } : {}), ...row.cells },
          originalIndex: idx,
          key: row.key,
        }));

    const matched = sourceItems.filter((item) => {
      if (needle) {
        const haystack = Object.values(item.fields)
          .filter((v) => v !== null && v !== undefined && typeof v !== "object")
          .map(String)
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(needle)) return false;
      }

      for (const [col, expected] of eqEntries) {
        const actual = item.fields[col];
        if (actual === undefined) return false;
        if (String(actual).trim().toLowerCase() !== String(expected).trim().toLowerCase()) {
          return false;
        }
      }

      for (const [col, range] of rangeEntries) {
        const rawVal = item.fields[col];
        const num =
          typeof rawVal === "number"
            ? rawVal
            : Number(String(rawVal ?? "").replace(/[^0-9.-]/g, ""));
        if (!Number.isFinite(num)) return false;
        if (range.min !== undefined && num < range.min) return false;
        if (range.max !== undefined && num > range.max) return false;
      }

      return true;
    });

    if (input.sortBy) {
      const desc = input.sortBy.startsWith("-");
      const sortCol = desc ? input.sortBy.slice(1) : input.sortBy;
      matched.sort((a, b) => {
        const va = a.fields[sortCol];
        const vb = b.fields[sortCol];
        const na = typeof va === "number" ? va : Number(va);
        const nb = typeof vb === "number" ? vb : Number(vb);
        if (Number.isFinite(na) && Number.isFinite(nb)) {
          return desc ? nb - na : na - nb;
        }
        const cmp = String(va ?? "").localeCompare(String(vb ?? ""));
        return desc ? -cmp : cmp;
      });
    }

    const offset = Math.max(0, input.offset ?? 0);
    const limit = Math.min(50, Math.max(1, input.limit ?? 15));

    const matchedNumericStats: Record<string, { min: number; max: number; sum: number }> = {};
    if (matched.length > 0) {
      for (const col of ds.columns) {
        let count = 0;
        let min = Infinity;
        let max = -Infinity;
        let sum = 0;
        for (const item of matched) {
          const v = item.fields[col];
          if (typeof v === "number" && Number.isFinite(v)) {
            count++;
            if (v < min) min = v;
            if (v > max) max = v;
            sum += v;
          }
        }
        if (count > 0) {
          matchedNumericStats[col] = {
            min: Number(min.toFixed(2)),
            max: Number(max.toFixed(2)),
            sum: Number(sum.toFixed(2)),
          };
        }
      }
    }

    return {
      ds,
      totalMatched: matched.length,
      ...(Object.keys(matchedNumericStats).length > 0 ? { matchedNumericStats } : {}),
      sliced: matched.slice(offset, offset + limit).map((m) => ({
        record: m.record,
        originalIndex: m.originalIndex,
        key: m.key,
      })),
    };
  }
}
