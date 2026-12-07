import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { CodeArtifactInspector } from "./components/CodeArtifactInspector";
import { ConfigDiffTable } from "./components/ConfigDiffTable";
import { KpiEditorModal } from "./components/KpiEditorModal";
import { KpiStrip } from "./components/KpiStrip";
import { Icon, type IconName } from "./components/Icons";
import { LogLogLogo } from "./components/LogLogLogo";
import { MetricChart } from "./components/MetricChart";
import { PanelEditorModal } from "./components/PanelEditorModal";
import { ReportComposer } from "./components/ReportComposer";
import { SidebarSection } from "./components/SidebarSection";
import {
  deleteViewApi,
  fetchConfigDiff,
  fetchReports,
  fetchRuns,
  fetchScalars,
  fetchViews,
  logoutApi,
  saveViewApi,
} from "./lib/api";
import { getRunColor } from "./lib/colors";
import { buildDefaultViewConfig } from "./lib/defaults";
import { inferUnitForMetric } from "./lib/math";
import { SIDEBAR_BASE_W, SIDEBAR_RAIL_W, useSidebarLayout } from "./lib/useSidebarLayout";
import { useResolvedTheme } from "./lib/useResolvedTheme";
import type {
  AlertItem,
  ConfigDiffResponse,
  DashboardViewConfig,
  FrozenReportSummary,
  PanelConfig,
  RunMeta,
  SavedView,
  ScalarTuple,
  ServerPolicy,
  XMode,
} from "./lib/types";

type TabKey = "charts" | "config" | "inspect" | "reports";

export function App() {
  const [tab, setTab] = useState<TabKey>("charts");
  const sidebar = useSidebarLayout();
  const [runs, setRuns] = useState<RunMeta[]>([]);
  const [metrics, setMetrics] = useState<string[]>([]);
  const [roots, setRoots] = useState<string[]>([]);
  const [serverPolicy, setServerPolicy] = useState<ServerPolicy>({
    read_only: false,
    hide_code: false,
    auth_enabled: false,
  });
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
  const lastRunsSigRef = useRef("");
  const lastScalarsSigRef = useRef("");
  const lastAlertsSigRef = useRef("");

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 2800);
  };

  // Applied during render (idempotent) rather than in an effect: charts resolve their
  // theme-stepped run colours while rendering, so the attribute must already be current.
  const themeAttr = view?.theme || "dark";
  // Re-render on OS light/dark switches while on "system" so run swatches re-resolve.
  useResolvedTheme(view?.theme);
  if (typeof document !== "undefined" && document.documentElement.getAttribute("data-theme") !== themeAttr) {
    document.documentElement.setAttribute("data-theme", themeAttr);
  }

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

      // Avoid replacing React state with fresh object references when nothing changed on disk.
      const runsSig = runsRes.runs
        .map((r) => `${r.run_key}:${r.status}:${r.last_step}:${r.updated_at}:${r.artifact_count}:${r.media_count}:${r.alert_count}`)
        .join("|") + "::" + runsRes.metrics.join(",");
      if (runsSig !== lastRunsSigRef.current || !initializedRef.current) {
        lastRunsSigRef.current = runsSig;
        setRuns(runsRes.runs);
        setMetrics(runsRes.metrics);
        setRoots(runsRes.roots);
      }
      if (runsRes.server) {
        setServerPolicy((prev) =>
          prev.read_only === runsRes.server!.read_only &&
          prev.hide_code === runsRes.server!.hide_code &&
          prev.auth_enabled === runsRes.server!.auth_enabled
            ? prev
            : runsRes.server!
        );
      }

      const scalarsSig = Object.keys(scalRes.scalars)
        .sort()
        .map((rk) => {
          const md = scalRes.scalars[rk] || {};
          return (
            rk +
            ":" +
            Object.keys(md)
              .sort()
              .map((m) => {
                const arr = md[m];
                const n = arr?.length || 0;
                const first = n ? arr[0] : null;
                const mid = n > 2 ? arr[n >> 1] : null;
                const last = n ? arr[n - 1] : null;
                return `${m}=${n}:${first ? `${first[0]},${first[2]}` : ""}:${mid ? `${mid[0]},${mid[2]}` : ""}:${last ? `${last[0]},${last[2]}` : ""}`;
              })
              .join(";")
          );
        })
        .join("|");
      if (scalarsSig !== lastScalarsSigRef.current || !initializedRef.current) {
        lastScalarsSigRef.current = scalarsSig;
        setScalars(scalRes.scalars);
      }

      const nextAlerts = scalRes.alerts || {};
      const alertsSig = Object.keys(nextAlerts)
        .sort()
        .map((rk) => `${rk}=${nextAlerts[rk]?.length || 0}`)
        .join("|");
      if (alertsSig !== lastAlertsSigRef.current || !initializedRef.current) {
        lastAlertsSigRef.current = alertsSig;
        setAlerts(nextAlerts);
      }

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
  const statusLine = error
    ? "Connection error"
    : `${runs.length} ${runs.length === 1 ? "run" : "runs"} · ${metrics.length} ${metrics.length === 1 ? "metric" : "metrics"}`;

  const railButtons: { key: TabKey; icon: IconName; label: string; shortLabel: string }[] = [
    { key: "charts", icon: "charts", label: "Charts", shortLabel: "Charts" },
    { key: "config", icon: "config", label: "Config Diff", shortLabel: "Config" },
    { key: "inspect", icon: "code", label: "Code & Artifacts", shortLabel: "Code" },
    { key: "reports", icon: "reports", label: "Frozen Reports", shortLabel: "Reports" },
  ];

  const isCollapsedDesktop = !sidebar.isMobile && sidebar.collapsed;
  const selectTab = (next: TabKey) => {
    setTab(next);
    if (sidebar.isMobile) sidebar.setMobileOpen(false);
  };
  const openAddPanel = () => {
    setEditingPanel("new");
    if (sidebar.isMobile) sidebar.setMobileOpen(false);
  };

  return (
    <div
      class={`app-shell ${sidebar.resizing ? "resizing" : ""} ${sidebar.isMobile ? "is-mobile" : ""}`}
      style={{
        "--sidebar-w": `${sidebar.effectiveWidth}px`,
        "--sidebar-base-w": `${SIDEBAR_BASE_W}px`,
        "--sidebar-scale": String(sidebar.scale),
      }}
    >
      {/* Mobile sticky header bar + backdrop when off-canvas drawer is open */}
      {sidebar.isMobile && (
        <header class="mobile-topbar">
          <div class="mobile-topbar-row">
            <button
              type="button"
              class="btn icon ghost"
              aria-label="Open controls & runs"
              aria-expanded={sidebar.mobileOpen}
              onClick={() => sidebar.setMobileOpen(true)}
            >
              <Icon name="menu" size={18} />
            </button>
            <div class="mobile-brand">
              <LogLogLogo size={24} />
              <div class="mobile-brand-text">
                <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                  <span class="mobile-brand-name">LogLog</span>
                  {serverPolicy.read_only && <span class="badge">read-only</span>}
                </div>
                <span class={`status-sub ${error ? "error" : ""}`}>{statusLine}</span>
              </div>
            </div>
            <div class="mobile-topbar-actions">
              <button
                type="button"
                class="btn icon ghost"
                aria-label="Add chart panel"
                title="Add chart panel"
                onClick={openAddPanel}
              >
                <Icon name="plus" size={16} />
              </button>
              <button
                type="button"
                class="btn icon ghost"
                aria-label="Refresh now"
                title="Refresh now"
                onClick={refreshData}
              >
                <Icon name="refresh" size={15} />
              </button>
              <button
                type="button"
                class="btn icon ghost"
                aria-label="Cycle theme"
                title={`Theme: ${currentView.theme}`}
                onClick={() => {
                  const next = currentView.theme === "dark" ? "light" : currentView.theme === "light" ? "system" : "dark";
                  updateView({ theme: next });
                }}
              >
                <Icon name={currentView.theme === "dark" ? "moon" : currentView.theme === "light" ? "sun" : "contrast"} size={15} />
              </button>
              {serverPolicy.auth_enabled && (
                <button
                  type="button"
                  class="btn icon ghost"
                  aria-label="Lock session"
                  title="Lock session (sign out)"
                  onClick={() => logoutApi()}
                >
                  <Icon name="lock" size={15} />
                </button>
              )}
            </div>
          </div>
          <nav class="mobile-tabs" aria-label="Primary views">
            {railButtons.map((b) => (
              <button
                key={b.key}
                type="button"
                class={`mobile-tab-btn ${tab === b.key ? "active" : ""}`}
                onClick={() => setTab(b.key)}
              >
                <Icon name={b.icon} size={14} />
                <span>{b.shortLabel}</span>
              </button>
            ))}
          </nav>
        </header>
      )}

      {sidebar.isMobile && sidebar.mobileOpen && (
        <div
          class="sidebar-backdrop"
          aria-hidden="true"
          onClick={() => sidebar.setMobileOpen(false)}
        />
      )}

      {/* ================================================================= */}
      {/* FIXED, RESIZABLE LEFT SIDEBAR (desktop) / OFF-CANVAS DRAWER (mobile) */}
      {/* ================================================================= */}
      <aside
        class={`sidebar ${isCollapsedDesktop ? "collapsed" : ""} ${
          sidebar.isMobile ? (sidebar.mobileOpen ? "mobile-drawer open" : "mobile-drawer") : ""
        }`}
        aria-hidden={sidebar.isMobile && !sidebar.mobileOpen ? true : undefined}
      >
        <div class="sidebar-head">
          {!isCollapsedDesktop && (
            <div class="brand">
              <LogLogLogo size={30} />
              <div class="brand-text">
                <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                  <h1>LogLog</h1>
                  {serverPolicy.read_only && (
                    <span class="badge" title="Shared read-only mode — local layout tweaks stay in your browser">
                      read-only
                    </span>
                  )}
                </div>
                <div class={`status-sub ${error ? "error" : ""}`}>{statusLine}</div>
                <div class="status-sub root" title={roots.join(", ")}>
                  {shortRoot}
                </div>
              </div>
            </div>
          )}
          {sidebar.isMobile ? (
            <button
              class="btn icon ghost"
              title="Close menu"
              aria-label="Close menu"
              onClick={() => sidebar.setMobileOpen(false)}
            >
              <Icon name="close" size={16} />
            </button>
          ) : (
            <button
              class="btn icon ghost"
              title={sidebar.collapsed ? "Expand sidebar" : "Collapse sidebar"}
              aria-label={sidebar.collapsed ? "Expand sidebar" : "Collapse sidebar"}
              onClick={() => sidebar.setCollapsed(!sidebar.collapsed)}
            >
              <Icon name="sidebar" />
            </button>
          )}
        </div>

        {isCollapsedDesktop ? (
          <div class="sidebar-rail">
            {railButtons.map((b) => (
              <button
                key={b.key}
                class={`rail-btn ${tab === b.key ? "active" : ""}`}
                title={b.label}
                aria-label={b.label}
                onClick={() => selectTab(b.key)}
              >
                <Icon name={b.icon} size={18} />
              </button>
            ))}
            <div class="rail-sep" />
            <button class="rail-btn cta" title="Add chart panel" aria-label="Add chart panel" onClick={openAddPanel}>
              <Icon name="plus" size={18} />
            </button>
            <button class="rail-btn" title="Refresh now" aria-label="Refresh now" onClick={refreshData}>
              <Icon name="refresh" size={18} />
            </button>
          </div>
        ) : (
          <>
            <div class="sidebar-scroll">
              {/* Primary CTA + Navigation */}
              <div class="sidebar-section nav">
                <button class="btn cta block lg" onClick={openAddPanel}>
                  <Icon name="plus" size={15} />
                  Add Chart Panel
                </button>
                <nav class="sidebar-nav">
                  {railButtons.map((b) => (
                    <button
                      key={b.key}
                      class={`sidebar-nav-btn ${tab === b.key ? "active" : ""}`}
                      onClick={() => selectTab(b.key)}
                    >
                      <Icon name={b.icon} size={15} />
                      <span class="sidebar-nav-label">{b.label}</span>
                      {b.key === "charts" && <span class="badge">{currentView.panels.length}</span>}
                      {b.key === "reports" && <span class="badge">{reports.length}</span>}
                    </button>
                  ))}
                </nav>
              </div>

              {/* Chart Defaults (each panel can override independently) */}
              <SidebarSection
                id="defaults"
                title="Chart Defaults"
                hint="Default X/Y scales and smoothing for panels set to Global"
                open={sidebar.isSectionOpen("defaults")}
                onToggle={sidebar.toggleSection}
              >
                <div class="sidebar-row">
                  <span class="sidebar-label">X-axis</span>
                  <div class="pill-group full">
                    {(["step", "tokens", "wall", "metric"] as XMode[]).map((m) => (
                      <button
                        key={m}
                        class={`btn ${currentView.xMode === m ? "active" : ""}`}
                        onClick={() => updateView({ xMode: m })}
                      >
                        {m === "tokens" ? "Tokens" : m === "step" ? "Step" : m === "wall" ? "Wall" : "Metric"}
                      </button>
                    ))}
                  </div>
                </div>

                {currentView.xMode === "metric" && (
                  <div class="sidebar-row">
                    <span class="sidebar-label" />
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
                  </div>
                )}

                <div class="sidebar-row">
                  <span class="sidebar-label">Scale</span>
                  <div class="pill-group full">
                    <button
                      class={`btn ${currentView.logX ? "active" : ""}`}
                      onClick={() => updateView({ logX: !currentView.logX })}
                      title="Default X-axis scale for panels set to Global"
                    >
                      X: {currentView.logX ? "Log" : "Lin"}
                    </button>
                    <button
                      class={`btn ${currentView.logY ? "active" : ""}`}
                      onClick={() => updateView({ logY: !currentView.logY })}
                      title="Default Y-axis scale for panels set to Global"
                    >
                      Y: {currentView.logY ? "Log" : "Lin"}
                    </button>
                  </div>
                </div>

                <label class="sidebar-row" title="Default EMA smoothing for panels without per-panel smooth">
                  <span class="sidebar-label">Smooth</span>
                  <span class="sidebar-slider">
                    <input
                      type="range"
                      min="0"
                      max="0.95"
                      step="0.05"
                      value={currentView.smoothAlpha}
                      onInput={(e) => updateView({ smoothAlpha: parseFloat((e.target as HTMLInputElement).value) })}
                    />
                    <span class="sidebar-slider-value">{currentView.smoothAlpha.toFixed(2)}</span>
                  </span>
                </label>

                <label class="sidebar-check">
                  <input
                    type="checkbox"
                    checked={currentView.showRawGhost}
                    onChange={(e) => updateView({ showRawGhost: (e.target as HTMLInputElement).checked })}
                  />
                  <span>Show raw series behind smoothed line</span>
                </label>
              </SidebarSection>

              {/* Runs */}
              <SidebarSection
                id="runs"
                title="Runs"
                count={matchingRuns.length === runs.length ? runs.length : `${matchingRuns.length}/${runs.length}`}
                open={sidebar.isSectionOpen("runs")}
                onToggle={sidebar.toggleSection}
              >
                {runs.length > 1 && (
                  <input
                    class="input full"
                    placeholder="Filter runs (regex)…"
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
                          aria-label={isHidden ? `Show ${label}` : `Hide ${label}`}
                          onChange={() => {
                            updateView({
                              hiddenRuns: isHidden
                                ? currentView.hiddenRuns.filter((x) => x !== r.run_key)
                                : [...currentView.hiddenRuns, r.run_key],
                            });
                          }}
                        />
                        <label title="Change run color" class="color-swatch-wrap">
                          <span class="color-swatch" style={{ background: color }} />
                          <input
                            type="color"
                            value={color}
                            onInput={(e) =>
                              updateView({
                                runColors: { ...currentView.runColors, [r.run_key]: (e.target as HTMLInputElement).value },
                              })
                            }
                          />
                        </label>
                        <button
                          type="button"
                          class="sidebar-run-name"
                          title={`${label} (step ${r.last_step}) — click to inspect`}
                          onClick={() => {
                            setInspectRunKey(r.run_key);
                            setTab("inspect");
                          }}
                        >
                          {label}
                        </button>
                        {runs.length >= 2 && (
                          <button
                            class={`btn xs ${isPinned ? "active" : "ghost"}`}
                            title={isPinned ? "Baseline for delta (Δ) panels" : "Set as baseline for delta (Δ) panels"}
                            aria-label={isPinned ? `${label} is the baseline` : `Set ${label} as baseline`}
                            aria-pressed={isPinned}
                            onClick={() => updateView({ baselineRunKey: r.run_key })}
                          >
                            <Icon name={isPinned ? "starFilled" : "star"} size={13} />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </SidebarSection>

              {/* Quick Metric Picker */}
              <SidebarSection
                id="metrics"
                title="Quick Add Metric"
                count={metrics.length}
                open={sidebar.isSectionOpen("metrics")}
                onToggle={sidebar.toggleSection}
              >
                <input
                  class="input full"
                  placeholder="Search metrics to plot…"
                  value={metricQuickFilter}
                  onInput={(e) => setMetricQuickFilter((e.target as HTMLInputElement).value)}
                />
                <div class="sidebar-metric-list">
                  {sidebarFilteredMetrics.map((m) => {
                    const slash = m.lastIndexOf("/");
                    return (
                      <button
                        type="button"
                        key={m}
                        class="sidebar-metric-row"
                        title={`Add "${m}" as a new chart panel`}
                        onClick={() => handlePinQuickMetric(m, "line")}
                      >
                        <span class="sidebar-metric-name">
                          {slash >= 0 && <span class="sidebar-metric-prefix">{m.slice(0, slash + 1)}</span>}
                          {m.slice(slash + 1)}
                        </span>
                        <Icon name="plus" size={13} class="sidebar-metric-add" />
                      </button>
                    );
                  })}
                  {sidebarFilteredMetrics.length === 0 && (
                    <div class="sidebar-empty">
                      {metricQuickFilter.trim() ? `No metrics match “${metricQuickFilter}”` : "No metrics logged yet."}
                    </div>
                  )}
                  {metrics.length > sidebarFilteredMetrics.length && sidebarFilteredMetrics.length > 0 && (
                    <div class="sidebar-empty">Type to filter all {metrics.length} metrics…</div>
                  )}
                </div>
              </SidebarSection>

              {/* Saved Views & Reports */}
              <SidebarSection
                id="views"
                title="Layout Views"
                count={savedViews.length || undefined}
                open={sidebar.isSectionOpen("views")}
                onToggle={sidebar.toggleSection}
              >
                <select
                  class="select full"
                  value={activeViewId}
                  onChange={(e) => handleLoadView((e.target as HTMLSelectElement).value)}
                >
                  <option value="">{savedViews.length ? "Load a saved view…" : "No saved views yet"}</option>
                  {savedViews.map((v) => (
                    <option key={v.id} value={v.id}>{v.name}</option>
                  ))}
                </select>
                <div class="sidebar-btn-grid">
                  {!serverPolicy.read_only && (
                    <button class="btn" onClick={handleSaveNamedView}>Save View</button>
                  )}
                  <button
                    class="btn"
                    onClick={() => {
                      setView(buildDefaultViewConfig(runs, metrics));
                      setActiveViewId("");
                      showToast("Reset to default layout");
                    }}
                  >
                    Reset
                  </button>
                  <button class="btn" onClick={handleExportViewJson}>Export JSON</button>
                  <button class="btn" onClick={handleImportViewJson}>Import JSON</button>
                </div>
                {activeViewId && !serverPolicy.read_only && (
                  <button class="btn danger block" onClick={handleDeleteView}>
                    Delete Selected View
                  </button>
                )}
                <button class="btn block" onClick={() => setTab("reports")}>
                  <Icon name="reports" size={14} />
                  {serverPolicy.read_only ? "View Frozen Reports" : "Freeze Shareable Report"}
                </button>
              </SidebarSection>
            </div>

            {/* Pinned Sidebar Footer */}
            <div class="sidebar-footer">
              <label class="sidebar-footer-refresh" title="Auto-refresh interval">
                <span>Auto</span>
                <select
                  class="select"
                  value={String(autoRefreshSec)}
                  onChange={(e) => setAutoRefreshSec(Number((e.target as HTMLSelectElement).value))}
                >
                  <option value="0">Off</option>
                  <option value="5">5s</option>
                  <option value="15">15s</option>
                  <option value="30">30s</option>
                </select>
              </label>
              <div class="sidebar-footer-actions">
                <button
                  class="btn icon ghost"
                  onClick={refreshData}
                  aria-label="Refresh now"
                  title={lastUpdated ? `Refresh now · last updated ${new Date(lastUpdated * 1000).toLocaleTimeString()}` : "Refresh now"}
                >
                  <Icon name="refresh" size={15} />
                </button>
                <button
                  class="btn icon ghost"
                  title={`Theme: ${currentView.theme} (click to cycle Dark / Light / System)`}
                  aria-label="Cycle theme"
                  onClick={() => {
                    const next = currentView.theme === "dark" ? "light" : currentView.theme === "light" ? "system" : "dark";
                    updateView({ theme: next });
                  }}
                >
                  <Icon name={currentView.theme === "dark" ? "moon" : currentView.theme === "light" ? "sun" : "contrast"} size={15} />
                </button>
                {serverPolicy.auth_enabled && (
                  <button
                    class="btn icon ghost"
                    title="Lock session (sign out)"
                    aria-label="Lock session"
                    onClick={() => logoutApi()}
                  >
                    <Icon name="lock" size={15} />
                  </button>
                )}
              </div>
            </div>
          </>
        )}
      </aside>

      {/* Drag handle (desktop only): scales the sidebar; double-click to reset, drag left to collapse */}
      {!sidebar.isMobile && (
        <div
          class="sidebar-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          aria-valuemin={SIDEBAR_RAIL_W}
          aria-valuemax={sidebar.maxWidth()}
          aria-valuenow={sidebar.effectiveWidth}
          aria-valuetext={sidebar.collapsed ? "Collapsed" : `${Math.round(sidebar.scale * 100)}% size`}
          tabIndex={0}
          title="Drag to scale the sidebar · double-click to reset · drag far left to collapse"
          {...sidebar.handleProps}
        >
          <span class="sidebar-resizer-grip" aria-hidden="true" />
          {sidebar.resizing && (
            <span class="sidebar-resizer-badge" aria-hidden="true">
              {sidebar.collapsed ? "Collapse" : `${Math.round(sidebar.scale * 100)}%`}
            </span>
          )}
        </div>
      )}

      {/* ================================================================= */}
      {/* SCROLLABLE MAIN WORKSPACE                                         */}
      {/* ================================================================= */}
      <main class="main-content">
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
          onEditKpis={() => setEditingKpis(true)}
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
                  {explorerOpen ? "Hide groups" : "Show groups"}
                  <Icon name="caret" size={12} class={explorerOpen ? "flip" : undefined} />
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
                                style={{ color: "var(--accent-text)", fontWeight: 700 }}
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
          <CodeArtifactInspector
            runs={matchingRuns}
            initialRunKey={inspectRunKey}
            hideCode={serverPolicy.hide_code}
          />
        )}

        {tab === "reports" && (
          <ReportComposer
            runs={runs}
            view={currentView}
            reports={reports}
            readOnly={serverPolicy.read_only}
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
