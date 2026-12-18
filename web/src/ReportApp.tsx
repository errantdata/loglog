import { marked } from "marked";
import { useEffect, useState } from "preact/hooks";
import { CodeDiffView } from "./components/CodeArtifactInspector";
import { ConfigDiffTable } from "./components/ConfigDiffTable";
import { KpiStrip } from "./components/KpiStrip";
import { LogLogLogo } from "./components/LogLogLogo";
import { MetricChart } from "./components/MetricChart";
import { buildDefaultViewConfig } from "./lib/defaults";
import type { DashboardViewConfig, FrozenReportPayload, PanelConfig, XMode } from "./lib/types";
import { Icon } from "./components/Icons";
import { useResolvedTheme } from "./lib/useResolvedTheme";

declare global {
  interface Window {
    __LOGLOG_REPORT__?: FrozenReportPayload | null;
  }
}

export function ReportApp() {
  const payload = window.__LOGLOG_REPORT__;
  const [onlyDiff, setOnlyDiff] = useState(true);
  const [selectedCodeRun, setSelectedCodeRun] = useState<string>("");

  const allMetrics = payload
    ? Array.from(new Set(payload.runs.flatMap((r) => r.metrics || []))).sort()
    : [];

  const [view, setView] = useState<DashboardViewConfig>(() => {
    const base = buildDefaultViewConfig(payload?.runs || [], allMetrics);
    return {
      ...base,
      ...(payload?.view || {}),
      panels: payload?.panels || base.panels,
      theme: (payload?.view?.theme as DashboardViewConfig["theme"]) || "dark",
    };
  });

  // Allow per-panel interactive lin/log & smooth exploration even inside offline frozen reports!
  const [panelOverrides, setPanelOverrides] = useState<Record<string, PanelConfig>>({});

  // Set during render so charts resolve theme-stepped run colours against the current theme.
  const themeAttr = view.theme || "dark";
  useResolvedTheme(view.theme); // re-render on OS light/dark switches while on "system"
  if (document.documentElement.getAttribute("data-theme") !== themeAttr) {
    document.documentElement.setAttribute("data-theme", themeAttr);
  }

  useEffect(() => {
    if (payload) {
      const keys = Object.keys(payload.code_patches || {});
      if (keys.length && !selectedCodeRun) setSelectedCodeRun(keys[0]);
    }
  }, [payload, selectedCodeRun]);

  if (!payload) {
    return (
      <div class="container">
        <div class="panel">
          <div class="panel-title">No frozen report payload embedded.</div>
        </div>
      </div>
    );
  }

  const updateView = (patch: Partial<DashboardViewConfig>) =>
    setView((prev) => ({ ...prev, ...patch }));

  const visibleRuns = payload.runs.filter((r) => !view.hiddenRuns.includes(r.run_key));
  const displayedRuns = view.deselectedRunsDisplay === "dim" ? payload.runs : visibleRuns;

  return (
    <div class="container">
      <header class="topbar">
        <div class="topbar-row">
          <div class="brand">
            <LogLogLogo size={28} />
            <div>
              <h1>{payload.meta.title}</h1>
              <div class="status-sub">
                ❄ Frozen LogLog Snapshot ({payload.meta.hash}) · {payload.meta.run_count} run(s) ·{" "}
                {new Date(payload.meta.created_at * 1000).toLocaleString()}
                {payload.meta.max_step != null ? ` · frozen at step ≤ ${payload.meta.max_step}` : ""}
              </div>
              {payload.meta.description && (
                <div class="panel-sub" style={{ marginTop: "2px" }}>{payload.meta.description}</div>
              )}
            </div>
          </div>

          <div class="controls">
            <div class="pill-group">
              {(["tokens", "step", "wall"] as XMode[]).map((m) => (
                <button
                  key={m}
                  class={`btn ${view.xMode === m ? "active" : ""}`}
                  onClick={() => updateView({ xMode: m })}
                >
                  {m === "tokens" ? "X: Tokens" : m === "step" ? "X: Step" : "X: Wall"}
                </button>
              ))}
            </div>
            <button class={`btn ${view.logX ? "active" : ""}`} onClick={() => updateView({ logX: !view.logX })}>
              {view.logX ? "X: Log" : "X: Lin"}
            </button>
            <button class={`btn ${view.logY ? "active" : ""}`} onClick={() => updateView({ logY: !view.logY })}>
              {view.logY ? "Y: Log" : "Y: Lin"}
            </button>
            <label class="slider-wrap">
              Smooth
              <input
                type="range"
                min="0"
                max="0.95"
                step="0.05"
                value={view.smoothAlpha}
                onInput={(e) => updateView({ smoothAlpha: parseFloat((e.target as HTMLInputElement).value) })}
              />
              <span>{view.smoothAlpha.toFixed(2)}</span>
            </label>
            <button
              class="btn sm"
              onClick={() => updateView({ theme: view.theme === "dark" ? "light" : "dark" })}
            >
              <Icon name={view.theme === "dark" ? "moon" : "sun"} size={13} />
              {view.theme === "dark" ? "Dark" : "Light"}
            </button>
          </div>
        </div>
      </header>

      <div class="panel-grid">
        {payload.blocks.map((blk) => {
          if (blk.type === "markdown") {
            return (
              <div key={blk.id} class="panel col-12 md-body" dangerouslySetInnerHTML={{ __html: marked.parse(blk.content) as string }} />
            );
          }
          if (blk.type === "kpi_strip") {
            return (
              <div key={blk.id} class="col-12">
                <KpiStrip
                  runs={displayedRuns}
                  allRuns={payload.runs}
                  view={view}
                  readOnly
                  onPinBaseline={(rk) => updateView({ baselineRunKey: rk })}
                />
              </div>
            );
          }
          if (blk.type === "panel") {
            const p = panelOverrides[blk.panel.id] || blk.panel;
            return (
              <MetricChart
                key={blk.id}
                panel={p}
                runs={displayedRuns}
                allRuns={payload.runs}
                availableMetrics={allMetrics}
                scalars={payload.scalars}
                alerts={payload.alerts || {}}
                view={view}
                onUpdate={(updated) =>
                  setPanelOverrides((prev) => ({ ...prev, [updated.id]: updated }))
                }
                onPatch={(patch) =>
                  setPanelOverrides((prev) => ({
                    ...prev,
                    [blk.panel.id]: { ...(prev[blk.panel.id] || blk.panel), ...patch },
                  }))
                }
              />
            );
          }
          if (blk.type === "config_diff") {
            return (
              <div key={blk.id} class="col-12">
                <ConfigDiffTable
                  data={payload.config_diff}
                  allRuns={payload.runs}
                  runColors={view.runColors}
                  runAliases={view.runAliases}
                  onlyDiff={onlyDiff}
                  onToggleOnlyDiff={setOnlyDiff}
                />
              </div>
            );
          }
          if (blk.type === "code_diff") {
            const keys = Object.keys(payload.code_patches || {});
            if (!keys.length) return null;
            const curKey = selectedCodeRun || keys[0];
            return (
              <div key={blk.id} class="panel col-12">
                <div class="panel-head">
                  <div class="panel-title">Frozen Code Snapshots</div>
                  <select
                    class="select"
                    value={curKey}
                    onChange={(e) => setSelectedCodeRun((e.target as HTMLSelectElement).value)}
                  >
                    {keys.map((k) => (
                      <option key={k} value={k}>{k}</option>
                    ))}
                  </select>
                </div>
                <CodeDiffView diffText={payload.code_patches[curKey] || ""} />
              </div>
            );
          }
          if (blk.type === "artifacts") {
            const entries = Object.entries(payload.artifacts || {}).filter(([, arr]) => arr.length > 0);
            if (!entries.length) return null;
            return (
              <div key={blk.id} class="panel col-12">
                <div class="panel-head">
                  <div class="panel-title">Frozen Artifact Manifests</div>
                </div>
                <table class="data-table">
                  <thead>
                    <tr>
                      <th>Run</th>
                      <th>Artifact</th>
                      <th>Type</th>
                      <th>Storage</th>
                      <th>Files</th>
                      <th>Total Bytes</th>
                    </tr>
                  </thead>
                  <tbody>
                    {entries.flatMap(([rk, list]) =>
                      list.map((art: any) => (
                        <tr key={`${rk}-${art.id || art.name}`}>
                          <td>{rk}</td>
                          <td><b>{art.name}:{art.version}</b></td>
                          <td>{art.type}</td>
                          <td>{(art.storage_tiers || []).join(", ")}</td>
                          <td>{art.file_count}</td>
                          <td>{(art.total_bytes || 0).toLocaleString()}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            );
          }
          return null;
        })}
      </div>
    </div>
  );
}
