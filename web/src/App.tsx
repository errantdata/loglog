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

const LOCAL_STORAGE_KEY = "loglog.activeView.v1";

type TabKey = "charts" | "config" | "inspect" | "reports";

export function App() {
  const [tab, setTab] = useState<TabKey>("charts");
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
  const [autoRefreshSec, setAutoRefreshSec] = useState<number>(15);
  const [editingPanel, setEditingPanel] = useState<PanelConfig | "new" | null>(null);
  const [editingKpis, setEditingKpis] = useState(false);
  const [explorerOpen, setExplorerOpen] = useState(false);
  const [inspectRunKey, setInspectRunKey] = useState<string | null>(null);

  const initializedRef = useRef(false);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 2800);
  };

  // Apply theme attribute on <html>
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", view?.theme || "dark");
  }, [view?.theme]);

  // Persist current view draft to localStorage
  useEffect(() => {
    if (!view) return;
    try {
      localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(view));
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
        const freshDefault = buildDefaultViewConfig(runsRes.runs, runsRes.metrics);
        let restored: DashboardViewConfig | null = null;
        try {
          const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
          if (raw) {
            const parsed = JSON.parse(raw) as Partial<DashboardViewConfig>;
            // Only reuse stored panels if at least one metric overlaps with this dataset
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

  // Initial load + views + reports
  useEffect(() => {
    refreshData();
    fetchViews().then((r) => setSavedViews(r.views)).catch(() => {});
    fetchReports().then((r) => setReports(r.reports)).catch(() => {});
  }, [refreshData]);

  // Auto-refresh interval
  useEffect(() => {
    if (autoRefreshSec <= 0) return;
    const id = window.setInterval(refreshData, autoRefreshSec * 1000);
    return () => window.clearInterval(id);
  }, [autoRefreshSec, refreshData]);

  // Filtered runs (by search string / regex)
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

  // Refresh config diff when tab === "config"
  useEffect(() => {
    if (tab !== "config") return;
    const keys = visibleRuns.map((r) => r.run_key);
    fetchConfigDiff(keys, onlyDiffCfg).then(setConfigDiff).catch(() => setConfigDiff(null));
  }, [tab, visibleRuns, onlyDiffCfg]);

  // Metric explorer groups by prefix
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

  const updateView = (patch: Partial<DashboardViewConfig>) => {
    setView((prev) => (prev ? { ...prev, ...patch } : prev));
  };

  const handleSavePanel = (panel: PanelConfig) => {
    if (!view) return;
    const exists = view.panels.some((p) => p.id === panel.id);
    const nextPanels = exists
      ? view.panels.map((p) => (p.id === panel.id ? panel : p))
      : [...view.panels, panel];
    updateView({ panels: nextPanels });
    setEditingPanel(null);
  };

  const handleMovePanel = (panelId: string, dir: -1 | 1) => {
    if (!view) return;
    const idx = view.panels.findIndex((p) => p.id === panelId);
    const target = idx + dir;
    if (idx < 0 || target < 0 || target >= view.panels.length) return;
    const next = [...view.panels];
    [next[idx], next[target]] = [next[target], next[idx]];
    updateView({ panels: next });
  };

  const handlePinQuickMetric = (metric: string, kind: "line" | "delta" = "line") => {
    if (!view) return;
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
    updateView({ panels: [...view.panels, panel] });
    showToast(`Added panel: ${panel.title}`);
  };

  const handleSaveNamedView = async () => {
    if (!view) return;
    const existing = savedViews.find((v) => v.id === activeViewId);
    const name = window.prompt("Save current customizable layout as View:", existing?.name || "Scaling Layout");
    if (!name || !name.trim()) return;
    try {
      const res = await saveViewApi({
        id: existing && existing.name === name.trim() ? existing.id : undefined,
        name: name.trim(),
        config: view,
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
    if (!view) return;
    const blob = new Blob([JSON.stringify(view, null, 2)], { type: "application/json" });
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

  const currentView = view || buildDefaultViewConfig(runs, metrics);

  return (
    <div class="container">
      {/* Sticky Top Bar */}
      <header class="topbar">
        <div class="topbar-row">
          <div class="brand">
            <span class="brand-dot" />
            <div>
              <h1>LogLog</h1>
              <div class="status-sub">
                {error
                  ? `Fetch error: ${error}`
                  : `${runs.length} run(s) · ${metrics.length} metrics · ${roots[0] || "local"}${lastUpdated ? ` · updated ${new Date(lastUpdated * 1000).toLocaleTimeString()}` : ""}`}
              </div>
            </div>
          </div>

          <div class="nav-tabs">
            <button class={`nav-tab ${tab === "charts" ? "active" : ""}`} onClick={() => setTab("charts")}>
              Charts ({currentView.panels.length})
            </button>
            <button class={`nav-tab ${tab === "config" ? "active" : ""}`} onClick={() => setTab("config")}>
              Config Diff
            </button>
            <button class={`nav-tab ${tab === "inspect" ? "active" : ""}`} onClick={() => setTab("inspect")}>
              Code &amp; Artifacts
            </button>
            <button class={`nav-tab ${tab === "reports" ? "active" : ""}`} onClick={() => setTab("reports")}>
              Reports ({reports.length})
            </button>
          </div>

          <div class="controls">
            <select
              class="select"
              title="Saved dashboard views"
              value={activeViewId}
              onChange={(e) => handleLoadView((e.target as HTMLSelectElement).value)}
            >
              <option value="">Views ({savedViews.length})</option>
              {savedViews.map((v) => (
                <option key={v.id} value={v.id}>{v.name}</option>
              ))}
            </select>
            <button class="btn sm" onClick={handleSaveNamedView} title="Save current panels, KPIs & colors">Save View</button>
            {activeViewId && <button class="btn sm danger" onClick={handleDeleteView} title="Delete selected view">Del</button>}
            <button
              class="btn sm"
              title="Reset panels & KPIs to auto-detected default"
              onClick={() => {
                setView(buildDefaultViewConfig(runs, metrics));
                setActiveViewId("");
                showToast("Reset to default layout");
              }}
            >
              Reset
            </button>
            <button class="btn sm" title="Export view JSON" onClick={handleExportViewJson}>Export</button>
            <button class="btn sm" title="Import view JSON" onClick={handleImportViewJson}>Import</button>
            <button
              class="btn sm"
              title="Switch Dark / Light / System theme"
              onClick={() => {
                const next = currentView.theme === "dark" ? "light" : currentView.theme === "light" ? "system" : "dark";
                updateView({ theme: next });
              }}
            >
              {currentView.theme === "dark" ? "☾ Dark" : currentView.theme === "light" ? "☀ Light" : "◐ Sys"}
            </button>
            <button class="btn primary sm" onClick={() => setTab("reports")}>❄ Freeze Report</button>
          </div>
        </div>

        {/* Chart ergonomics bar (modeled directly on :6007 + customizable controls) */}
        <div class="topbar-row">
          <div class="controls">
            <div class="pill-group">
              {(["tokens", "step", "wall", "metric"] as XMode[]).map((m) => (
                <button
                  key={m}
                  class={`btn ${currentView.xMode === m ? "active" : ""}`}
                  onClick={() => updateView({ xMode: m })}
                >
                  {m === "tokens" ? "X: Tokens" : m === "step" ? "X: Step" : m === "wall" ? "X: Wall" : "X: Metric"}
                </button>
              ))}
            </div>

            {currentView.xMode === "metric" && (
              <select
                class="select"
                value={currentView.xMetric || ""}
                onChange={(e) => updateView({ xMetric: (e.target as HTMLSelectElement).value || null })}
              >
                <option value="">Choose X metric...</option>
                {metrics.map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
            )}

            <button
              class={`btn ${currentView.logX ? "active" : ""}`}
              onClick={() => updateView({ logX: !currentView.logX })}
            >
              {currentView.logX ? "X: Log" : "X: Linear"}
            </button>
            <button
              class={`btn ${currentView.logY ? "active" : ""}`}
              onClick={() => updateView({ logY: !currentView.logY })}
            >
              {currentView.logY ? "Y: Log" : "Y: Linear"}
            </button>

            <label class="slider-wrap" title="Exponential Moving Average smoothing">
              Smooth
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

            {currentView.smoothAlpha > 0 && (
              <button
                class={`btn sm ${currentView.showRawGhost ? "active" : ""}`}
                title="Show faint unsmoothed raw curve behind EMA"
                onClick={() => updateView({ showRawGhost: !currentView.showRawGhost })}
              >
                Ghost
              </button>
            )}
          </div>

          <div class="controls">
            <input
              class="input"
              style={{ width: "170px" }}
              placeholder="Filter runs (regex)..."
              value={runFilter}
              onInput={(e) => setRunFilter((e.target as HTMLInputElement).value)}
            />
            {tab === "charts" && (
              <>
                <button class="btn primary" onClick={() => setEditingPanel("new")}>+ Add Panel</button>
                <button class="btn" onClick={() => setEditingKpis(true)}>KPIs</button>
              </>
            )}
            <select
              class="select"
              title="Auto-refresh interval"
              value={String(autoRefreshSec)}
              onChange={(e) => setAutoRefreshSec(Number((e.target as HTMLSelectElement).value))}
            >
              <option value="0">Auto: Off</option>
              <option value="5">Auto: 5s</option>
              <option value="15">Auto: 15s</option>
              <option value="30">Auto: 30s</option>
            </select>
            <button class="btn" onClick={refreshData}>Refresh</button>
          </div>
        </div>
      </header>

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

      {/* Main Content Area */}
      {tab === "charts" && (
        <>
          <div class="panel-grid">
            {currentView.panels.map((panel) => (
              <MetricChart
                key={panel.id}
                panel={panel}
                runs={visibleRuns}
                allRuns={runs}
                scalars={scalars}
                alerts={alerts}
                view={currentView}
                onEdit={(p) => setEditingPanel(p)}
                onUpdate={(updated) =>
                  updateView({
                    panels: currentView.panels.map((p) => (p.id === updated.id ? updated : p)),
                  })
                }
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

          {/* Collapsible All-Metrics Explorer for one-click pinning */}
          <div class="explorer-bar">
            <div class="panel-head" style={{ marginBottom: 0 }}>
              <div class="panel-title">
                <span>Explore All Logged Metrics ({metrics.length})</span>
                <span class="panel-sub">Click any metric to pin as a chart or Matched-X Δ panel</span>
              </div>
              <button class="btn sm" onClick={() => setExplorerOpen(!explorerOpen)}>
                {explorerOpen ? "Hide Metrics ▲" : "Browse Metrics ▼"}
              </button>
            </div>

            {explorerOpen && (
              <div class="explorer-groups">
                {metricGroups.map(([prefix, list]) => (
                  <div key={prefix} class="explorer-group">
                    <div class="explorer-group-title">
                      <span>{prefix}/* ({list.length})</span>
                      <button
                        class="btn sm"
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
                        + Pin Group
                      </button>
                    </div>
                    <div class="chip-list">
                      {list.map((m) => (
                        <span key={m} class="chip" style={{ gap: "4px" }}>
                          <span onClick={() => handlePinQuickMetric(m, "line")} title="Pin as Line Chart">
                            + {m.includes("/") ? m.slice(prefix.length + 1) : m}
                          </span>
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

      {/* Modals */}
      {editingPanel && (
        <PanelEditorModal
          initial={editingPanel === "new" ? null : editingPanel}
          availableMetrics={metrics}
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
