import type {
  AlertItem,
  CodeDiffResponse,
  ConfigDiffResponse,
  DashboardViewConfig,
  FrozenReportSummary,
  PanelConfig,
  ReportBlock,
  RunDetailsResponse,
  RunMeta,
  SavedView,
  ScalarTuple,
  ServerPolicy,
} from "./types";

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(url, init);
  if (resp.status === 401) {
    if (typeof window !== "undefined") {
      window.location.reload();
    }
    throw new Error("401: Authentication required");
  }
  if (!resp.ok) {
    const txt = await resp.text().catch(() => resp.statusText);
    throw new Error(`${resp.status}: ${txt}`);
  }
  return resp.json() as Promise<T>;
}

export async function logoutApi(): Promise<void> {
  await fetch("/api/auth/logout", { method: "POST" });
  if (typeof window !== "undefined") {
    window.location.reload();
  }
}

export async function fetchRuns(refresh = true): Promise<{
  ts: number;
  roots: string[];
  runs: RunMeta[];
  metrics: string[];
  server?: ServerPolicy;
}> {
  return jsonFetch(`/api/runs?refresh=${refresh ? "true" : "false"}`);
}

export async function fetchScalars(params: {
  runs?: string[];
  metrics?: string[];
  maxPoints?: number;
  refresh?: boolean;
}): Promise<{
  ts: number;
  scalars: Record<string, Record<string, ScalarTuple[]>>;
  alerts: Record<string, AlertItem[]>;
}> {
  const q = new URLSearchParams();
  if (params.runs?.length) q.set("runs", params.runs.join(","));
  if (params.metrics?.length) q.set("metrics", params.metrics.join(","));
  if (params.maxPoints !== undefined) q.set("max_points", String(params.maxPoints));
  q.set("refresh", params.refresh === false ? "false" : "true");
  return jsonFetch(`/api/scalars?${q.toString()}`);
}

export async function fetchConfigDiff(runs: string[], onlyDiff: boolean): Promise<ConfigDiffResponse> {
  const q = new URLSearchParams();
  if (runs.length) q.set("runs", runs.join(","));
  q.set("only_diff", onlyDiff ? "true" : "false");
  return jsonFetch(`/api/config-diff?${q.toString()}`);
}

export async function fetchCodeDiff(runA: string, runB?: string): Promise<CodeDiffResponse> {
  const q = new URLSearchParams({ run_a: runA });
  if (runB) q.set("run_b", runB);
  return jsonFetch(`/api/code-diff?${q.toString()}`);
}

export async function fetchRunDetails(runKey: string): Promise<RunDetailsResponse> {
  const q = new URLSearchParams({ run_key: runKey });
  return jsonFetch(`/api/run/details?${q.toString()}`);
}

export async function fetchRunMediaJson(runKey: string, file: string): Promise<any> {
  const q = new URLSearchParams({ run_key: runKey, file });
  return jsonFetch(`/api/run/media?${q.toString()}`);
}

export async function fetchViews(): Promise<{ views: SavedView[] }> {
  return jsonFetch("/api/views");
}

export async function saveViewApi(payload: {
  id?: string;
  name: string;
  description?: string;
  config: DashboardViewConfig;
}): Promise<{ view: SavedView }> {
  return jsonFetch("/api/views", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export async function deleteViewApi(viewId: string): Promise<void> {
  await jsonFetch(`/api/views/${encodeURIComponent(viewId)}`, { method: "DELETE" });
}

export async function fetchReports(): Promise<{ reports: FrozenReportSummary[] }> {
  return jsonFetch("/api/reports");
}

export async function createReportApi(payload: {
  title: string;
  description?: string;
  markdown?: string;
  blocks?: ReportBlock[];
  run_keys?: string[];
  panels?: PanelConfig[];
  view_settings?: Partial<DashboardViewConfig>;
  max_step?: number | null;
  include_code_diffs?: boolean;
  include_artifacts?: boolean;
}): Promise<{ report: FrozenReportSummary & { html_bytes: number } }> {
  return jsonFetch("/api/reports", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}
