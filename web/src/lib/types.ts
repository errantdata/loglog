export type ScalarTuple = [number, number, number]; // [step, wall_time_sec, value]

export interface MetricDef {
  name: string;
  step_metric?: string;
  summary?: string;
  hidden?: boolean;
  goal?: string;
}

export interface RunMeta {
  run_key: string;
  id: string;
  project: string;
  name: string;
  source: "loglog" | "tfevents";
  path: string;
  status: string;
  group?: string | null;
  job_type?: string | null;
  tags: string[];
  notes: string;
  created_at: number;
  updated_at: number;
  last_step: number;
  frozen_max_step?: number;
  metric_defs: MetricDef[];
  git: Record<string, any>;
  host_info: Record<string, any>;
  config: Record<string, any>;
  summary: Record<string, any>;
  metrics: string[];
  has_code_patch: boolean;
  has_env: boolean;
  artifact_count: number;
  media_count: number;
  alert_count: number;
}

export interface AlertItem {
  title: string;
  text: string;
  level: string;
  step: number;
  timestamp: number;
}

export type XMode = "step" | "tokens" | "wall" | "metric";
export type PanelKind = "line" | "delta" | "expression";
export type YScaleMode = "inherit" | "linear" | "log";
export type UnitFormat = "auto" | "nats" | "pct" | "kps" | "delta" | "raw";
export type DeselectedRunsDisplay = "hide" | "dim";
export type RunSortBy = "name" | "created" | "updated" | "steps" | `metric:${string}`;
export type RunSortDir = "asc" | "desc";

export interface PanelConfig {
  id: string;
  title: string;
  subtitle?: string;
  kind: PanelKind;
  metrics: string[];
  expression?: string;
  colSpan: 4 | 6 | 12;
  height: number;
  yScale: YScaleMode;
  xModeOverride?: XMode | "inherit";
  xMetricOverride?: string | null;
  xScaleOverride?: "inherit" | "linear" | "log";
  yMin?: number | null;
  yMax?: number | null;
  unit?: UnitFormat;
  zeroLine?: boolean;
  smoothOverride?: number | null;
  showRawGhost?: boolean;
}

export interface KpiSlot {
  id: string;
  label: string;
  metric: string; // metric key or special "$step", "$eta", "$progress"
  format?: UnitFormat;
}

export interface DashboardViewConfig {
  xMode: XMode;
  xMetric: string | null;
  tokPerStep: number | null;
  totalSteps: number | null;
  logX: boolean;
  logY: boolean;
  smoothAlpha: number;
  showRawGhost: boolean;
  baselineRunKey: string | null;
  hiddenRuns: string[];
  deselectedRunsDisplay?: DeselectedRunsDisplay;
  runSortBy?: RunSortBy;
  runSortDir?: RunSortDir;
  bundleSweeps?: boolean;
  runAliases: Record<string, string>;
  runColors: Record<string, string>;
  compactKpis: boolean;
  kpiSlots: KpiSlot[];
  panels: PanelConfig[];
  theme: "dark" | "light" | "system";
}

export interface SavedView {
  id: string;
  name: string;
  description: string;
  config: DashboardViewConfig;
  created_at: number;
  updated_at: number;
}

export interface ConfigDiffResponse {
  runs: { run_key: string; name: string }[];
  rows: { key: string; differs: boolean; values: Record<string, any> }[];
  total_keys: number;
  identical_hidden: number;
}

export interface ServerPolicy {
  read_only: boolean;
  hide_code: boolean;
  auth_enabled: boolean;
}

export interface CodeDiffResponse {
  run_a: string;
  name_a?: string;
  git_a: Record<string, any>;
  run_b?: string;
  name_b?: string;
  git_b?: Record<string, any>;
  patch_a?: string;
  patch_b?: string;
  diff: string;
  hidden?: boolean;
  message?: string;
}

export interface RunDetailsResponse {
  meta: RunMeta;
  artifacts: any[];
  media: any[];
  alerts: AlertItem[];
  env: string;
  code_patch: string;
  hidden_code?: boolean;
  hidden_message?: string;
}

export type ReportBlock =
  | { id: string; type: "markdown"; content: string }
  | { id: string; type: "kpi_strip" }
  | { id: string; type: "panel"; panel: PanelConfig }
  | { id: string; type: "config_diff"; onlyDiff?: boolean }
  | { id: string; type: "code_diff"; runA?: string; runB?: string }
  | { id: string; type: "artifacts" };

export interface FrozenReportSummary {
  hash: string;
  title: string;
  description: string;
  run_keys: string[];
  created_at: number;
  permalink: string;
  download_url: string;
}

export interface FrozenReportPayload {
  schema_version: number;
  meta: {
    title: string;
    description: string;
    created_at: number;
    max_step: number | null;
    run_count: number;
    hash: string;
  };
  view: Partial<DashboardViewConfig>;
  blocks: ReportBlock[];
  panels: PanelConfig[];
  runs: RunMeta[];
  scalars: Record<string, Record<string, ScalarTuple[]>>;
  alerts: Record<string, AlertItem[]>;
  config_diff: ConfigDiffResponse;
  code_patches: Record<string, string>;
  artifacts: Record<string, any[]>;
  media: Record<string, any[]>;
}
