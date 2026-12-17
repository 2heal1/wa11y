import { useMemo, useState } from "react";

export interface Deployment {
  id: string;
  service: string;
  version: string;
  region: string;
  status: "healthy" | "degraded" | "pending";
  replicas: number;
  latencyMs: number;
  updatedAt: string;
}

const REGIONS = [
  "us-east-1",
  "us-west-2",
  "eu-west-1",
  "eu-central-1",
  "ap-southeast-1",
  "ap-northeast-1",
];

const SERVICES = [
  "api-gateway",
  "auth-service",
  "billing-worker",
  "search-indexer",
  "checkout-api",
  "media-encoder",
  "notify-relay",
  "analytics-ingest",
];

function createInitialDeployments(): Deployment[] {
  const rows: Deployment[] = [];
  for (let i = 1; i <= 48; i++) {
    const service = SERVICES[(i - 1) % SERVICES.length];
    const region = REGIONS[(i * 3) % REGIONS.length];
    const status: Deployment["status"] =
      i % 9 === 0 ? "degraded" : i % 7 === 0 ? "pending" : "healthy";
    const latencyMs = status === "degraded" ? 310 + (i * 17) % 240 : 22 + (i * 13) % 95;
    rows.push({
      id: `dep-${String(i).padStart(3, "0")}`,
      service,
      version: `v${1 + (i % 3)}.${i % 10}.${(i * 2) % 9}`,
      region,
      status,
      replicas: 2 + (i % 6),
      latencyMs,
      updatedAt: `2026-12-${String(1 + (i % 16)).padStart(2, "0")}`,
    });
  }
  return rows;
}

/**
 * Sample React business application with ZERO wa11y imports and ZERO hand-written tools.
 * Wa11yPlugin only extracts static metadata into agent-map.json at build time.
 */
export function CloudConsoleApp() {
  const [tab, setTab] = useState<"deployments" | "release" | "danger">("deployments");
  const [deployments, setDeployments] = useState<Deployment[]>(() => createInitialDeployments());
  const [regionFilter, setRegionFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Deployment | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  // Release form state
  const [serviceName, setServiceName] = useState("");
  const [version, setVersion] = useState("v2.4.0");
  const [targetRegion, setTargetRegion] = useState("eu-west-1");
  const [replicas, setReplicas] = useState(3);
  const [rolloutDate, setRolloutDate] = useState("2026-12-20");
  const [canary, setCanary] = useState(true);
  const [notes, setNotes] = useState("");
  const [confirmed, setConfirmed] = useState(false);

  const pageSize = 10;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return deployments.filter((d) => {
      if (regionFilter !== "all" && d.region !== regionFilter) return false;
      if (statusFilter !== "all" && d.status !== statusFilter) return false;
      if (q && !d.id.toLowerCase().includes(q) && !d.service.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [deployments, regionFilter, statusFilter, query]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const visibleRows = filtered.slice((safePage - 1) * pageSize, safePage * pageSize);

  const stats = useMemo(() => {
    const healthy = deployments.filter((d) => d.status === "healthy").length;
    const degraded = deployments.filter((d) => d.status === "degraded").length;
    const avgLatency = deployments.length
      ? Math.round(deployments.reduce((s, d) => s + d.latencyMs, 0) / deployments.length)
      : 0;
    return { total: deployments.length, healthy, degraded, avgLatency };
  }, [deployments]);

  function notify(msg: string) {
    setToast(msg);
  }

  function handleCreateRelease(e: React.FormEvent) {
    e.preventDefault();
    if (!confirmed || !serviceName.trim()) return;
    const next: Deployment = {
      id: `dep-${String(deployments.length + 1).padStart(3, "0")}`,
      service: serviceName.trim(),
      version: version.trim() || "v1.0.0",
      region: targetRegion,
      status: canary ? "pending" : "healthy",
      replicas: Number(replicas) || 1,
      latencyMs: 38,
      updatedAt: rolloutDate || "2026-12-20",
    };
    setDeployments((prev) => [next, ...prev]);
    notify(`Created release ${next.service} ${next.version} in ${next.region}${canary ? " (canary)" : ""}.`);
    setServiceName("");
    setNotes("");
    setConfirmed(false);
    setPage(1);
    setTab("deployments");
  }

  function handleDeleteOne(id: string) {
    setDeployments((prev) => prev.filter((d) => d.id !== id));
    if (selected?.id === id) setSelected(null);
    notify(`Deleted deployment ${id}.`);
  }

  function handlePurgeStale() {
    const before = deployments.length;
    setDeployments((prev) => prev.filter((d) => d.status === "healthy"));
    const removed = before - deployments.filter((d) => d.status === "healthy").length;
    notify(`Purged ${removed} non-healthy deployments.`);
  }

  return (
    <div id="wa11y-app-root" className="app-shell">
      <div className="app-header">
        <div>
          <h2>Nimbus Cloud Console</h2>
          <p className="muted">Vanilla React app · 0 wa11y imports · 0 hand-written tools</p>
        </div>
        <div className="tab-group" role="tablist" aria-label="Console sections">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "deployments"}
            className={tab === "deployments" ? "tab active" : "tab"}
            onClick={() => setTab("deployments")}
          >
            Deployments
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "release"}
            className={tab === "release" ? "tab active" : "tab"}
            onClick={() => setTab("release")}
          >
            New Release
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "danger"}
            className={tab === "danger" ? "tab active" : "tab"}
            onClick={() => setTab("danger")}
          >
            Danger Zone
          </button>
        </div>
      </div>

      {toast && (
        <div className="toast" role="status">
          <span>{toast}</span>
          <button type="button" className="btn-ghost-xs" onClick={() => setToast(null)}>
            Dismiss
          </button>
        </div>
      )}

      {tab === "deployments" && (
        <div className="stack-md">
          <div className="kpi-grid">
            <div className="kpi">
              <span className="kpi-label">Total</span>
              <strong className="kpi-value">{stats.total}</strong>
            </div>
            <div className="kpi">
              <span className="kpi-label">Healthy</span>
              <strong className="kpi-value">{stats.healthy}</strong>
            </div>
            <div className="kpi">
              <span className="kpi-label">Degraded</span>
              <strong className="kpi-value">{stats.degraded}</strong>
            </div>
            <div className="kpi">
              <span className="kpi-label">Avg Latency</span>
              <strong className="kpi-value">{stats.avgLatency} ms</strong>
            </div>
          </div>

          <div className="filter-bar">
            <label className="field-inline">
              <span>Search</span>
              <input
                type="text"
                value={query}
                placeholder="ID or service..."
                onChange={(e) => {
                  setQuery(e.target.value);
                  setPage(1);
                }}
              />
            </label>
            <label className="field-inline">
              <span>Region</span>
              <select
                value={regionFilter}
                onChange={(e) => {
                  setRegionFilter(e.target.value);
                  setPage(1);
                }}
              >
                <option value="all">All regions</option>
                {REGIONS.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </label>
            <label className="field-inline">
              <span>Status</span>
              <select
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(e.target.value);
                  setPage(1);
                }}
              >
                <option value="all">All statuses</option>
                <option value="healthy">healthy</option>
                <option value="degraded">degraded</option>
                <option value="pending">pending</option>
              </select>
            </label>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => {
                setQuery("");
                setRegionFilter("all");
                setStatusFilter("all");
                setPage(1);
              }}
            >
              Reset Filters
            </button>
          </div>

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Service</th>
                  <th>Version</th>
                  <th>Region</th>
                  <th>Status</th>
                  <th>Replicas</th>
                  <th>Latency</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((row) => (
                  <tr key={row.id}>
                    <td className="mono">{row.id}</td>
                    <td>{row.service}</td>
                    <td className="mono">{row.version}</td>
                    <td className="mono">{row.region}</td>
                    <td>
                      <span className={`pill pill-${row.status}`}>{row.status}</span>
                    </td>
                    <td className="mono">{row.replicas}</td>
                    <td className="mono">{row.latencyMs} ms</td>
                    <td className="row-actions">
                      <button
                        type="button"
                        className="btn-ghost-xs"
                        onClick={() => setSelected(row)}
                      >
                        Inspect
                      </button>
                      <button
                        type="button"
                        className="btn-danger-xs"
                        data-danger="true"
                        onClick={() => handleDeleteOne(row.id)}
                      >
                        Delete
                      </button>
                    </td>
                  </tr>
                ))}
                {visibleRows.length === 0 && (
                  <tr>
                    <td colSpan={8} className="empty-cell">
                      No deployments match the current filters.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <div className="pager">
            <span className="muted">
              Showing {visibleRows.length} of {filtered.length} matching deployments (page{" "}
              {safePage}/{totalPages})
            </span>
            <div className="pager-btns">
              <button
                type="button"
                className="btn-secondary"
                disabled={safePage <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                Previous
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={safePage >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              >
                Next
              </button>
            </div>
          </div>
        </div>
      )}

      {tab === "release" && (
        <form className="card form-grid" onSubmit={handleCreateRelease}>
          <div className="form-header">
            <h3>Create New Release</h3>
            <p className="muted">
              Notice the submit button is disabled until Service Name is filled and Confirmation is
              checked — Wa11yPlugin extracts that rule into <code>disabledBecause</code>.
            </p>
          </div>
          <label className="field">
            <span>Service Name</span>
            <input
              type="text"
              value={serviceName}
              placeholder="e.g. billing-worker"
              onChange={(e) => setServiceName(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Version</span>
            <input
              type="text"
              value={version}
              placeholder="v2.4.0"
              onChange={(e) => setVersion(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Target Region</span>
            <select value={targetRegion} onChange={(e) => setTargetRegion(e.target.value)}>
              {REGIONS.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Replicas</span>
            <input
              type="number"
              min={1}
              max={20}
              value={replicas}
              onChange={(e) => setReplicas(Number(e.target.value))}
            />
          </label>
          <label className="field">
            <span>Rollout Date</span>
            <input
              type="date"
              value={rolloutDate}
              onChange={(e) => setRolloutDate(e.target.value)}
            />
          </label>
          <label className="field field-checkbox">
            <input
              type="checkbox"
              checked={canary}
              onChange={(e) => setCanary(e.target.checked)}
            />
            <span>Enable canary rollout (10% traffic)</span>
          </label>
          <label className="field field-full">
            <span>Release Notes</span>
            <textarea
              rows={3}
              value={notes}
              placeholder="Summary of changes..."
              onChange={(e) => setNotes(e.target.value)}
            />
          </label>
          <label className="field field-checkbox field-full">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
            />
            <span>I confirm this release passed staging checks</span>
          </label>
          <div className="form-actions field-full">
            <button type="submit" className="btn-primary" disabled={!confirmed || !serviceName.trim()}>
              Submit Release
            </button>
          </div>
        </form>
      )}

      {tab === "danger" && (
        <div className="card danger-card">
          <h3>Danger Zone</h3>
          <p className="muted">
            Destructive actions carry <code>data-danger="true"</code> (or standard UI library danger
            classes). With <code>failClosedOnDanger: true</code>, wa11y blocks them unless an{" "}
            <code>allow</code> callback explicitly approves.
          </p>
          <div className="danger-row">
            <div>
              <strong>Purge all non-healthy deployments</strong>
              <p className="muted">
                Permanently removes {stats.total - stats.healthy} degraded or pending deployments.
              </p>
            </div>
            <button
              type="button"
              className="btn-danger"
              data-danger="true"
              onClick={handlePurgeStale}
            >
              Purge Non-Healthy
            </button>
          </div>
        </div>
      )}

      {selected && (
        <div className="modal-backdrop" onClick={() => setSelected(null)}>
          <div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-label={`Deployment ${selected.id}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-head">
              <h3>
                {selected.service} <span className="mono muted">{selected.id}</span>
              </h3>
              <button type="button" className="btn-ghost-xs" onClick={() => setSelected(null)}>
                Close
              </button>
            </div>
            <dl className="detail-grid">
              <dt>Version</dt>
              <dd className="mono">{selected.version}</dd>
              <dt>Region</dt>
              <dd className="mono">{selected.region}</dd>
              <dt>Status</dt>
              <dd>{selected.status}</dd>
              <dt>Replicas</dt>
              <dd className="mono">{selected.replicas}</dd>
              <dt>Latency</dt>
              <dd className="mono">{selected.latencyMs} ms</dd>
              <dt>Updated</dt>
              <dd className="mono">{selected.updatedAt}</dd>
            </dl>
          </div>
        </div>
      )}
    </div>
  );
}
