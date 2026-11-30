import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { CodeArtifactInspector } from "./components/CodeArtifactInspector";
import { ConfigDiffTable } from "./components/ConfigDiffTable";
import { KpiEditorModal } from "./components/KpiEditorModal";
import { KpiStrip } from "./components/KpiStrip";
import { MetricChart } from "./components/MetricChart";
import { PanelEditorModal } from "./components/PanelEditorModal";
import { ReportComposer } from "./components/ReportComposer";
import {
  deleteViewApi,
  fetchConfigDiff,
  fetchReports,
  fetchRuns,
  fetchScalars,
  fetchViews,
  saveViewApi,
} from "./lib/api";
import { getRunColor } from "./lib/colors";
import { buildDefaultViewConfig } from "./lib/defaults";
import { inferUnitForMetric } from "./lib/math";
import type {
  AlertItem,
  ConfigDiffResponse,
  DashboardViewConfig,
  FrozenReportSummary,
  PanelConfig,
  RunMeta,
  SavedView,
  ScalarTuple,
  XMode,
} from "./lib/types";

type TabKey = "charts" | "config" | "inspect" | "reports";

export function App() {
  const [tab, setTab] = useState<TabKey>("charts");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [runs, setRuns] = useState<RunMeta[]>([]);
  const [metrics, setMetrics] = useState<string[]>([]);
  const [roots, setRoots] = useState<string[]>([]);
  const [scalars, setScalars] = useState<Record<string, Record<string, ScalarTuple[]>>>({});
  const [alerts, setAlerts] = useState<Record<string, AlertItem[]>>({});
  const [configDiff, setConfigDiff] = useState<ConfigDiffResponse | null>(null);
  const [onlyDiffCfg, setOnlyDiffCfg] = useState(true);
  const [savedViews, setSavedViews] = useState<SavedView[]>([]);
  const [activeViewId, setActiveViewId] = useState<string>("");
  const [reports, setReports] = useState<FrozenReportSummary[]>([]);
  const [lastUpdated, setLastUpdated] = useState<number>(0);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const [view, setView] = useState<DashboardViewConfig | null>(null);
  const [runFilter, setRunFilter] = useState("");
  const [metricQuickFilter, setMetricQuickFilter] = useState("");
  const [autoRefreshSec, setAutoRefreshSec] = useState<number>(15);
  const [editingPanel, setEditingPanel] = useState<PanelConfig | "new" | null>(null);
  const [editingKpis, setEditingKpis] = useState(false);
  const [explorerOpen, setExplorerOpen] = useState(false);
  const [inspectRunKey, setInspectRunKey] = useState<string | null>(null);

  const initializedRef = useRef(false);
  const storageKeyRef = useRef("loglog.activeView.v2");

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 2800);
  };

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", view?.theme || "dark");
  }, [view?.theme]);

  useEffect(() => {
    if (!view || !initializedRef.current) return;
    try {
      localStorage.setItem(storageKeyRef.current, JSON.stringify(view));
    } catch {
      // ignore storage quota
    }
  }, [view]);

  const refreshData = useCallback(async () => {
    try {
      const [runsRes, scalRes] = await Promise.all([
        fetchRuns(true),
        fetchScalars({ maxPoints: 1500, refresh: false }),
      ]);
      setRuns(runsRes.runs);
      setMetrics(runsRes.metrics);
      setRoots(runsRes.roots);
      setScalars(scalRes.scalars);
      setAlerts(scalRes.alerts || {});
      setLastUpdated(scalRes.ts || runsRes.ts);
      setError(null);

      if (!initializedRef.current) {
        initializedRef.current = true;
        storageKeyRef.current = `loglog.activeView.v2:${(runsRes.roots || []).join("|")}`;
        const freshDefault = buildDefaultViewConfig(runsRes.runs, runsRes.metrics);
        let restored: DashboardViewConfig | null = null;
        try {
          const raw = localStorage.getItem(storageKeyRef.current);
          if (raw) {
            const parsed = JSON.parse(raw) as Partial<DashboardViewConfig>;
            const overlap = (parsed.panels || []).some(
              (p) =>
                p.kind === "expression" ||
                p.metrics.some((m) => runsRes.metrics.includes(m))
            );
            if (overlap && parsed.panels?.length) {
              restored = {
                ...freshDefault,
                ...parsed,
                baselineRunKey:
                  parsed.baselineRunKey && runsRes.runs.some((r) => r.run_key === parsed.baselineRunKey)
                    ? parsed.baselineRunKey
                    : freshDefault.baselineRunKey,
              };
            }
          }
        } catch {
          restored = null;
        }
        setView(restored || freshDefault);
      }
    } catch (e: any) {
      setError(String(e?.message || e));
    }
  }, []);

  useEffect(() => {
    refreshData();
    fetchViews().then((r) => setSavedViews(r.views)).catch(() => {});
    fetchReports().then((r) => setReports(r.reports)).catch(() => {});
  }, [refreshData]);

  useEffect(() => {
    if (autoRefreshSec <= 0) return;
    const id = window.setInterval(refreshData, autoRefreshSec * 1000);
    return () => window.clearInterval(id);
  }, [autoRefreshSec, refreshData]);

  const matchingRuns = useMemo(() => {
    const q = runFilter.trim();
    if (!q) return runs;
    let re: RegExp | null = null;
    try {
      re = new RegExp(q, "i");
    } catch {
      re = null;
    }
    return runs.filter((r) => {
      const hay = [
        r.name,
        view?.runAliases[r.run_key] || "",
        r.project,
        r.group || "",
        r.source,
        ...(r.tags || []),
      ].join(" ");
      return re ? re.test(hay) : hay.toLowerCase().includes(q.toLowerCase());
    });
  }, [runs, runFilter, view?.runAliases]);

  const visibleRuns = useMemo(() => {
    if (!view) return matchingRuns;
    return matchingRuns.filter((r) => !view.hiddenRuns.includes(r.run_key));
  }, [matchingRuns, view]);

  useEffect(() => {
    if (tab !== "config") return;
    const keys = visibleRuns.map((r) => r.run_key);
    fetchConfigDiff(keys, onlyDiffCfg).then(setConfigDiff).catch(() => setConfigDiff(null));
  }, [tab, visibleRuns, onlyDiffCfg]);

  const metricGroups = useMemo(() => {
    const groups = new Map<string, string[]>();
    for (const m of metrics) {
      const prefix = m.includes("/") ? m.split("/")[0] : "other";
      const arr = groups.get(prefix) || [];
      arr.push(m);
      groups.set(prefix, arr);
    }
    return Array.from(groups.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [metrics]);

  const sidebarFilteredMetrics = useMemo(() => {
    const q = metricQuickFilter.trim().toLowerCase();
    return metrics.filter((m) => !q || m.toLowerCase().includes(q)).slice(0, 60);
  }, [metrics, metricQuickFilter]);

  const updateView = (
    patch: Partial<DashboardViewConfig> | ((prev: DashboardViewConfig) => DashboardViewConfig)
  ) => {
    setView((prev) => {
      const base = prev || buildDefaultViewConfig(runs, metrics);
      return typeof patch === "function" ? patch(base) : { ...base, ...patch };
    });
  };

  const patchPanel = (panelId: string, patch: Partial<PanelConfig>) => {
    updateView((prev) => ({
      ...prev,
      panels: prev.panels.map((p) => (p.id === panelId ? { ...p, ...patch } : p)),
    }));
  };

  const currentView = view || buildDefaultViewConfig(runs, metrics);

  const handleSavePanel = (panel: PanelConfig) => {
    const exists = currentView.panels.some((p) => p.id === panel.id);
    const nextPanels = exists
      ? currentView.panels.map((p) => (p.id === panel.id ? panel : p))
      : [...currentView.panels, panel];
    updateView({ panels: nextPanels });
    setEditingPanel(null);
    setTab("charts");
  };

  const handleMovePanel = (panelId: string, dir: -1 | 1) => {
    const idx = currentView.panels.findIndex((p) => p.id === panelId);
    const target = idx + dir;
    if (idx < 0 || target < 0 || target >= currentView.panels.length) return;
    const next = [...currentView.panels];
    [next[idx], next[target]] = [next[target], next[idx]];
    updateView({ panels: next });
  };

  const handlePinQuickMetric = (metric: string, kind: "line" | "delta" = "line") => {
    const panel: PanelConfig = {
      id: `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      title: kind === "delta" ? `Δ ${metric}` : metric,
      kind,
      metrics: [metric],
      colSpan: 6,
      height: 255,
      yScale: kind === "delta" ? "linear" : metric.toLowerCase().includes("loss") ? "inherit" : "linear",
      unit: kind === "delta" ? "delta" : inferUnitForMetric(metric),
      zeroLine: kind === "delta",
    };
    updateView({ panels: [...currentView.panels, panel] });
    setTab("charts");
    showToast(`Added panel: ${panel.title}`);
  };

  const handleSaveNamedView = async () => {
    const existing = savedViews.find((v) => v.id === activeViewId);
    const name = window.prompt("Save current customizable layout as View:", existing?.name || "My Layout");
    if (!name || !name.trim()) return;
    try {
      const res = await saveViewApi({
        id: existing && existing.name === name.trim() ? existing.id : undefined,
        name: name.trim(),
        config: currentView,
      });
      setSavedViews((prev) => [res.view, ...prev.filter((v) => v.id !== res.view.id)]);
      setActiveViewId(res.view.id);
      showToast(`Saved view "${res.view.name}"`);
    } catch (e: any) {
      showToast(`Failed to save view: ${e.message}`);
    }
  };

  const handleLoadView = (viewId: string) => {
    setActiveViewId(viewId);
    if (!viewId) return;
    const found = savedViews.find((v) => v.id === viewId);
    if (found) {
      setView(found.config);
      showToast(`Loaded view "${found.name}"`);
    }
  };

  const handleDeleteView = async () => {
    if (!activeViewId) return;
    try {
      await deleteViewApi(activeViewId);
      setSavedViews((prev) => prev.filter((v) => v.id !== activeViewId));
      setActiveViewId("");
      showToast("Deleted saved view");
    } catch (e: any) {
      showToast(`Delete failed: ${e.message}`);
    }
  };

  const handleExportViewJson = () => {
    const blob = new Blob([JSON.stringify(currentView, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "loglog-view.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleImportViewJson = () => {
    const inp = document.createElement("input");
    inp.type = "file";
    inp.accept = ".json,application/json";
    inp.onchange = async () => {
      const file = inp.files?.[0];
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text()) as DashboardViewConfig;
        if (Array.isArray(parsed.panels)) {
          setView(parsed);
          showToast(`Imported layout from ${file.name}`);
        }
      } catch {
        showToast("Invalid view JSON file");
      }
    };
    inp.click();
  };

  const shortRoot = roots[0] ? roots[0].split("/").slice(-2).join("/") : "local";

  return (
    <div class="app-shell">
      {/* ================================================================= */}
      {/* FIXED LEFT SIDEBAR (never moves while scrolling charts)           */}
      {/* ================================================================= */}
      <aside class={`sidebar ${sidebarCollapsed ? "collapsed" : ""}`}>
        <div class="sidebar-head">
          {!sidebarCollapsed && (
            <div class="brand">
              <span class="brand-dot" />
              <div style={{ minWidth: 0 }}>
                <h1>LogLog</h1>
                <div class="status-sub" title={roots.join(", ")}>
                  {error ? "Connection error" : `${runs.length} run · ${metrics.length}m · ${shortRoot}`}
                </div>
              </div>
            </div>
          )}
          <button
            class="btn icon"
            title={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
            onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
          >
            {sidebarCollapsed ? "»" : "«"}
          </button>
        </div>

        {sidebarCollapsed ? (
          <div class="sidebar-rail">
            <button class={`btn icon ${tab === "charts" ? "active" : ""}`} title="Charts" onClick={() => setTab("charts")}>📈</button>
            <button class={`btn icon ${tab === "config" ? "active" : ""}`} title="Config Diff" onClick={() => setTab("config")}>⚙</button>
            <button class={`btn icon ${tab === "inspect" ? "active" : ""}`} title="Code & Artifacts" onClick={() => setTab("inspect")}>📦</button>
            <button class={`btn icon ${tab === "reports" ? "active" : ""}`} title="Frozen Reports" onClick={() => setTab("reports")}>❄</button>
            <button class="btn icon primary" title="Add Panel" onClick={() => setEditingPanel("new")}>+</button>
            <button class="btn icon" title="Refresh" onClick={refreshData}>↻</button>
          </div>
        ) : (
          <>
            <div class="sidebar-scroll">
              {/* Primary CTA + Navigation */}
              <div class="sidebar-section">
                <button class="btn primary block" onClick={() => setEditingPanel("new")}>
                  + Add Chart Panel
                </button>
                <nav class="sidebar-nav">
                  <button class={`sidebar-nav-btn ${tab === "charts" ? "active" : ""}`} onClick={() => setTab("charts")}>
                    <span>Charts</span>
                    <span class="badge">{currentView.panels.length}</span>
                  </button>
                  <button class={`sidebar-nav-btn ${tab === "config" ? "active" : ""}`} onClick={() => setTab("config")}>
                    <span>Config Diff</span>
                  </button>
                  <button class={`sidebar-nav-btn ${tab === "inspect" ? "active" : ""}`} onClick={() => setTab("inspect")}>
                    <span>Code &amp; Artifacts</span>
                  </button>
                  <button class={`sidebar-nav-btn ${tab === "reports" ? "active" : ""}`} onClick={() => setTab("reports")}>
                    <span>Frozen Reports</span>
                    <span class="badge">{reports.length}</span>
                  </button>
                </nav>
              </div>

              {/* Global Defaults (each panel can override independently!) */}
              <div class="sidebar-section">
                <div class="sidebar-section-head" title="Default X/Y scales and smoothing for panels set to Global">
                  <span>Global Defaults</span>
                </div>

                <div class="field">
                  <label class="field-label">Default X-Axis</label>
                  <div class="pill-group full">
                    {(["step", "tokens", "wall", "metric"] as XMode[]).map((m) => (
                      <button
                        key={m}
                        class={`btn xs ${currentView.xMode === m ? "active" : ""}`}
                        onClick={() => updateView({ xMode: m })}
                      >
                        {m === "tokens" ? "Tok" : m === "step" ? "Step" : m === "wall" ? "Wall" : "Metric"}
                      </button>
                    ))}
                  </div>
                </div>

                {currentView.xMode === "metric" && (
                  <select
                    class="select full"
                    value={currentView.xMetric || ""}
                    onChange={(e) => updateView({ xMetric: (e.target as HTMLSelectElement).value || null })}
                  >
                    <option value="">Choose X metric...</option>
                    {metrics.map((m) => (
                      <option key={m} value={m}>{m}</option>
                    ))}
                  </select>
                )}

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "6px" }}>
                  <button
                    class={`btn sm ${currentView.logX ? "active" : ""}`}
                    onClick={() => updateView({ logX: !currentView.logX })}
                    title="Default X-axis scale for panels set to Global"
                  >
                    {currentView.logX ? "X: Log" : "X: Lin"}
                  </button>
                  <button
                    class={`btn sm ${currentView.logY ? "active" : ""}`}
                    onClick={() => updateView({ logY: !currentView.logY })}
                    title="Default Y-axis scale for panels set to Global"
                  >
                    {currentView.logY ? "Y: Log" : "Y: Lin"}
                  </button>
                </div>

                <label class="slider-wrap full" title="Default EMA smoothing for panels without per-panel smooth">
                  <span>Smooth</span>
                  <input
                    type="range"
                    min="0"
                    max="0.95"
                    step="0.05"
                    value={currentView.smoothAlpha}
                    onInput={(e) => updateView({ smoothAlpha: parseFloat((e.target as HTMLInputElement).value) })}
                  />
                  <span>{currentView.smoothAlpha.toFixed(2)}</span>
                </label>

                <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "11.5px", color: "var(--muted)", cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={currentView.showRawGhost}
                    onChange={(e) => updateView({ showRawGhost: (e.target as HTMLInputElement).checked })}
                  />
                  <span>Show raw ghost behind smooth</span>
                </label>
              </div>

              {/* Runs */}
              <div class="sidebar-section">
                <div class="sidebar-section-head">
                  <span>Runs ({matchingRuns.length}/{runs.length})</span>
                  <button class="btn xs" onClick={() => setEditingKpis(true)} title="Customize KPI strip slots & ETA">
                    KPIs
                  </button>
                </div>
                {runs.length > 1 && (
                  <input
                    class="input full"
                    placeholder="Filter runs (regex)..."
                    value={runFilter}
                    onInput={(e) => setRunFilter((e.target as HTMLInputElement).value)}
                  />
                )}
                <div class="sidebar-run-list">
                  {matchingRuns.map((r) => {
                    const idx = Math.max(0, runs.findIndex((x) => x.run_key === r.run_key));
                    const color = getRunColor(r.run_key, idx, currentView.runColors);
                    const isHidden = currentView.hiddenRuns.includes(r.run_key);
                    const isPinned = runs.length >= 2 && currentView.baselineRunKey === r.run_key;
                    const label = currentView.runAliases[r.run_key] || r.name;
                    return (
                      <div key={r.run_key} class={`sidebar-run-row ${isHidden ? "hidden-run" : ""}`}>
                        <input
                          type="checkbox"
                          checked={!isHidden}
                          title={isHidden ? "Show run" : "Hide run"}
                          onChange={() => {
                            updateView({
                              hiddenRuns: isHidden
                                ? currentView.hiddenRuns.filter((x) => x !== r.run_key)
                                : [...currentView.hiddenRuns, r.run_key],
                            });
                          }}
                        />
                        <label title="Change run color" style={{ display: "inline-flex", position: "relative", cursor: "pointer" }}>
                          <span class="color-swatch" style={{ background: color }} />
                          <input
                            type="color"
                            value={color}
                            onInput={(e) =>
                              updateView({
                                runColors: { ...currentView.runColors, [r.run_key]: (e.target as HTMLInputElement).value },
                              })
                            }
                            style={{ position: "absolute", opacity: 0, width: 0, height: 0 }}
                          />
                        </label>
                        <span
                          class="sidebar-run-name"
                          title={`${label} (step ${r.last_step}) — click to inspect`}
                          onClick={() => {
                            setInspectRunKey(r.run_key);
                            setTab("inspect");
                          }}
                        >
                          {label}
                        </span>
                        {runs.length >= 2 && (
                          <button
                            class={`btn xs ${isPinned ? "active" : ""}`}
                            title="Pin as Δ baseline"
                            onClick={() => updateView({ baselineRunKey: r.run_key })}
                          >
                            ★
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Quick Metric Picker right in the fixed sidebar */}
              <div class="sidebar-section">
                <div class="sidebar-section-head">
                  <span>Quick Add Metric ({metrics.length})</span>
                </div>
                <input
                  class="input full"
                  placeholder="Search metrics to plot..."
                  value={metricQuickFilter}
                  onInput={(e) => setMetricQuickFilter((e.target as HTMLInputElement).value)}
                />
                <div class="sidebar-metric-list">
                  {sidebarFilteredMetrics.map((m) => (
                    <div
                      key={m}
                      class="sidebar-metric-row"
                      title={`Click to add "${m}" as a new chart panel`}
                      onClick={() => handlePinQuickMetric(m, "line")}
                    >
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{m}</span>
                      <span style={{ color: "var(--c1)", fontWeight: 700 }}>+</span>
                    </div>
                  ))}
                  {metrics.length > sidebarFilteredMetrics.length && (
                    <div class="panel-sub" style={{ padding: "2px 6px" }}>
                      Type to filter all {metrics.length} metrics…
                    </div>
                  )}
                </div>
              </div>

              {/* Saved Views & Reports */}
              <div class="sidebar-section">
                <div class="sidebar-section-head">
                  <span>Layout Views</span>
                </div>
                <select
                  class="select full"
                  value={activeViewId}
                  onChange={(e) => handleLoadView((e.target as HTMLSelectElement).value)}
                >
                  <option value="">Saved Views ({savedViews.length})</option>
                  {savedViews.map((v) => (
                    <option key={v.id} value={v.id}>{v.name}</option>
                  ))}
                </select>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "5px" }}>
                  <button class="btn sm" onClick={handleSaveNamedView}>Save View</button>
                  <button
                    class="btn sm"
                    onClick={() => {
                      setView(buildDefaultViewConfig(runs, metrics));
                      setActiveViewId("");
                      showToast("Reset to default layout");
                    }}
                  >
                    Reset
                  </button>
                  <button class="btn sm" onClick={handleExportViewJson}>Export JSON</button>
                  <button class="btn sm" onClick={handleImportViewJson}>Import JSON</button>
                </div>
                {activeViewId && (
                  <button class="btn sm danger block" onClick={handleDeleteView}>
                    Delete Selected View
                  </button>
                )}
                <button class="btn sm block" onClick={() => setTab("reports")}>
                  ❄ Freeze Shareable Report
                </button>
              </div>
            </div>

            {/* Pinned Sidebar Footer */}
            <div class="sidebar-footer">
              <select
                class="select xs"
                title="Auto-refresh interval"
                value={String(autoRefreshSec)}
                onChange={(e) => setAutoRefreshSec(Number((e.target as HTMLSelectElement).value))}
              >
                <option value="0">Auto: Off</option>
                <option value="5">5s</option>
                <option value="15">15s</option>
                <option value="30">30s</option>
              </select>
              <button
                class="btn xs"
                onClick={refreshData}
                title={lastUpdated ? `Last updated ${new Date(lastUpdated * 1000).toLocaleTimeString()}` : "Refresh now"}
              >
                ↻ Refresh
              </button>
              <button
                class="btn xs"
                title="Switch Dark / Light / System theme"
                onClick={() => {
                  const next = currentView.theme === "dark" ? "light" : currentView.theme === "light" ? "system" : "dark";
                  updateView({ theme: next });
                }}
              >
                {currentView.theme === "dark" ? "☾" : currentView.theme === "light" ? "☀" : "◐"}
              </button>
            </div>
          </>
        )}
      </aside>

      {/* ================================================================= */}
      {/* SCROLLABLE MAIN WORKSPACE                                         */}
      {/* ================================================================= */}
      <main class={`main-content ${sidebarCollapsed ? "sidebar-collapsed" : ""}`}>
        {error && (
          <div class="panel" style={{ borderColor: "var(--danger)", color: "var(--danger)" }}>
            Fetch error: {error}
          </div>
        )}

        {/* Run KPI Strip */}
        <KpiStrip
          runs={matchingRuns}
          allRuns={runs}
          view={currentView}
          onPinBaseline={(rk) => updateView({ baselineRunKey: rk })}
          onToggleHidden={(rk) => {
            const exists = currentView.hiddenRuns.includes(rk);
            updateView({
              hiddenRuns: exists
                ? currentView.hiddenRuns.filter((x) => x !== rk)
                : [...currentView.hiddenRuns, rk],
            });
          }}
          onChangeColor={(rk, color) =>
            updateView({ runColors: { ...currentView.runColors, [rk]: color } })
          }
          onChangeAlias={(rk, alias) => {
            const next = { ...currentView.runAliases };
            if (alias) next[rk] = alias;
            else delete next[rk];
            updateView({ runAliases: next });
          }}
          onInspectRun={(rk) => {
            setInspectRunKey(rk);
            setTab("inspect");
          }}
        />

        {/* Charts View */}
        {tab === "charts" && (
          <>
            <div class="panel-grid">
              {currentView.panels.map((panel) => (
                <MetricChart
                  key={panel.id}
                  panel={panel}
                  runs={visibleRuns}
                  allRuns={runs}
                  availableMetrics={metrics}
                  scalars={scalars}
                  alerts={alerts}
                  view={currentView}
                  onEdit={(p) => setEditingPanel(p)}
                  onUpdate={(updated) => patchPanel(panel.id, updated)}
                  onPatch={(patch) => patchPanel(panel.id, patch)}
                  onDuplicate={(p) => {
                    const copy: PanelConfig = {
                      ...p,
                      id: `p-${Date.now().toString(36)}`,
                      title: `${p.title} (copy)`,
                    };
                    updateView({ panels: [...currentView.panels, copy] });
                  }}
                  onDelete={(pid) =>
                    updateView({ panels: currentView.panels.filter((p) => p.id !== pid) })
                  }
                  onMove={handleMovePanel}
                />
              ))}
            </div>

            {/* Grouped Metric Explorer for batch-pinning */}
            <div class="explorer-bar">
              <div class="panel-head" style={{ marginBottom: 0, alignItems: "center" }}>
                <div class="panel-title">
                  <span>Browse Metric Groups ({metricGroups.length} groups · {metrics.length} metrics)</span>
                  <span class="panel-sub">Pin individual metrics or an entire group at once</span>
                </div>
                <button class="btn sm" onClick={() => setExplorerOpen(!explorerOpen)}>
                  {explorerOpen ? "Hide Groups ▲" : "Show Groups ▼"}
                </button>
              </div>

              {explorerOpen && (
                <div class="explorer-groups">
                  {metricGroups.map(([prefix, list]) => (
                    <div key={prefix} class="explorer-group">
                      <div class="explorer-group-title">
                        <span>{prefix}/* ({list.length})</span>
                        <div style={{ display: "flex", gap: "4px" }}>
                          <button
                            class="btn xs"
                            title="Overlay all metrics in this group onto ONE chart"
                            onClick={() => {
                              const panel: PanelConfig = {
                                id: `p-${Date.now().toString(36)}`,
                                title: `${prefix}/* Overlay`,
                                kind: "line",
                                metrics: list.slice(0, 12),
                                colSpan: 12,
                                height: 290,
                                yScale: prefix.includes("loss") ? "inherit" : "linear",
                                unit: inferUnitForMetric(list[0] || ""),
                              };
                              updateView({ panels: [...currentView.panels, panel] });
                              showToast(`Pinned ${prefix}/* overlay chart`);
                            }}
                          >
                            + Overlay
                          </button>
                          <button
                            class="btn xs"
                            title="Pin each metric in this group as its own panel"
                            onClick={() => {
                              const newPanels: PanelConfig[] = list.map((m, i) => ({
                                id: `p-${Date.now().toString(36)}-${i}`,
                                title: m,
                                kind: "line",
                                metrics: [m],
                                colSpan: 6,
                                height: 230,
                                yScale: m.toLowerCase().includes("loss") ? "inherit" : "linear",
                                unit: inferUnitForMetric(m),
                              }));
                              updateView({ panels: [...currentView.panels, ...newPanels] });
                              showToast(`Pinned ${list.length} panels from ${prefix}/*`);
                            }}
                          >
                            + All
                          </button>
                        </div>
                      </div>
                      <div class="chip-list">
                        {list.map((m) => (
                          <span key={m} class="chip" style={{ gap: "4px" }}>
                            <span onClick={() => handlePinQuickMetric(m, "line")} title="Pin as Line Chart">
                              + {m.includes("/") ? m.slice(prefix.length + 1) : m}
                            </span>
                            {runs.length >= 2 && (
                              <span
                                style={{ color: "var(--c1)", fontWeight: 700 }}
                                title="Pin as Matched-X Delta (run − baseline)"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handlePinQuickMetric(m, "delta");
                                }}
                              >
                                Δ
                              </span>
                            )}
                          </span>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}

        {tab === "config" && (
          <ConfigDiffTable
            data={configDiff}
            allRuns={runs}
            runColors={currentView.runColors}
            runAliases={currentView.runAliases}
            onlyDiff={onlyDiffCfg}
            onToggleOnlyDiff={setOnlyDiffCfg}
          />
        )}

        {tab === "inspect" && (
          <CodeArtifactInspector runs={matchingRuns} initialRunKey={inspectRunKey} />
        )}

        {tab === "reports" && (
          <ReportComposer
            runs={runs}
            view={currentView}
            reports={reports}
            onCreated={(rep) => setReports((prev) => [rep, ...prev.filter((r) => r.hash !== rep.hash)])}
          />
        )}
      </main>

      {/* Modals */}
      {editingPanel && (
        <PanelEditorModal
          initial={editingPanel === "new" ? null : editingPanel}
          availableMetrics={metrics}
          globalSmooth={currentView.smoothAlpha}
          globalLogX={currentView.logX}
          globalLogY={currentView.logY}
          globalXMode={currentView.xMode}
          globalXMetric={currentView.xMetric}
          onSave={handleSavePanel}
          onClose={() => setEditingPanel(null)}
        />
      )}

      {editingKpis && (
        <KpiEditorModal
          view={currentView}
          availableMetrics={metrics}
          onSave={updateView}
          onClose={() => setEditingKpis(false)}
        />
      )}

      {toast && <div class="toast">{toast}</div>}
    </div>
  );
}
