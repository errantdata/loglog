import { useState } from "preact/hooks";
import { getRunColor } from "../lib/colors";
import { Icon } from "./Icons";
import { fmtTokens, fmtValue, inferUnitForMetric } from "../lib/math";
import type { DashboardViewConfig, DeselectedRunsDisplay, KpiSlot, RunMeta } from "../lib/types";

interface KpiStripProps {
  runs: RunMeta[];
  allRuns: RunMeta[];
  view: DashboardViewConfig;
  readOnly?: boolean;
  hiddenCount?: number;
  onPinBaseline: (runKey: string) => void;
  onToggleHidden?: (runKey: string) => void;
  onShowAllRuns?: () => void;
  onChangeDeselectedDisplay?: (mode: DeselectedRunsDisplay) => void;
  onChangeColor?: (runKey: string, color: string) => void;
  onChangeAlias?: (runKey: string, alias: string) => void;
  onInspectRun?: (runKey: string) => void;
  /** Opens the KPI slot / ETA editor; renders a "Customize KPIs" control above the cards. */
  onEditKpis?: () => void;
}

export function KpiStrip({
  runs,
  allRuns,
  view,
  readOnly = false,
  hiddenCount = 0,
  onPinBaseline,
  onToggleHidden,
  onShowAllRuns,
  onChangeDeselectedDisplay,
  onChangeColor,
  onChangeAlias,
  onInspectRun,
  onEditKpis,
}: KpiStripProps) {
  const [editingAlias, setEditingAlias] = useState<string | null>(null);
  const [aliasDraft, setAliasDraft] = useState("");
  const deselectedDisplay: DeselectedRunsDisplay = view.deselectedRunsDisplay || "hide";

  // Rendered even with zero runs: it's the only way to open the KPI editor or toggle deselected runs.
  const header =
    (!readOnly && (onEditKpis || hiddenCount > 0)) ? (
      <div class="kpi-strip-head">
        <div class="kpi-strip-title-wrap">
          <span class="kpi-strip-title">Run KPIs</span>
          {hiddenCount > 0 && (
            <span class="badge" title="Deselected runs in the Runs selector">
              {hiddenCount} {deselectedDisplay === "dim" ? "greyed out" : "hidden"}
            </span>
          )}
        </div>
        <div class="kpi-strip-actions">
          {hiddenCount > 0 && onChangeDeselectedDisplay && (
            <button
              type="button"
              class="btn menu-trigger"
              title={
                deselectedDisplay === "hide"
                  ? "Show deselected runs greyed out in KPIs and charts"
                  : "Hide deselected runs completely from KPIs and charts"
              }
              onClick={() =>
                onChangeDeselectedDisplay(deselectedDisplay === "hide" ? "dim" : "hide")
              }
            >
              {deselectedDisplay === "hide" ? "Show greyed out" : "Hide unchecked"}
            </button>
          )}
          {onEditKpis && (
            <button
              type="button"
              class="btn menu-trigger"
              title="Choose which metrics these cards show, and set total steps for progress & ETA"
              onClick={onEditKpis}
            >
              <Icon name="gear" size={13} />
              Customize KPIs
            </button>
          )}
        </div>
      </div>
    ) : null;

  if (!runs.length) {
    if (hiddenCount > 0) {
      return (
        <div class="kpi-strip">
          {header}
          <div class="kpi-empty-bar">
            <span>
              All {hiddenCount} {hiddenCount === 1 ? "run is" : "runs are"} deselected.
            </span>
            <div class="kpi-empty-actions">
              {onShowAllRuns && (
                <button type="button" class="btn sm primary" onClick={onShowAllRuns}>
                  Select all runs
                </button>
              )}
              {onChangeDeselectedDisplay && deselectedDisplay === "hide" && (
                <button
                  type="button"
                  class="btn sm"
                  onClick={() => onChangeDeselectedDisplay("dim")}
                >
                  Show greyed out
                </button>
              )}
            </div>
          </div>
        </div>
      );
    }
    return header ? <div class="kpi-strip">{header}</div> : null;
  }

  const isSingleRun = runs.length === 1;
  const canCompare = allRuns.length >= 2;

  const formatSlotValue = (run: RunMeta, slot: KpiSlot): string => {
    const s = run.summary || {};
    if (slot.metric === "$step") {
      return Number(run.frozen_max_step ?? run.last_step ?? 0).toLocaleString();
    }
    if (slot.metric === "$eta") {
      const step = Number(run.last_step || 0);
      const tps = Number(
        s["perf/real_tokens_per_second"] ?? s["perf/tokens_per_second"] ?? s["tokens_per_second"] ?? 0
      );
      if (view.totalSteps && view.tokPerStep && tps > 0 && step < view.totalSteps) {
        const remTok = (view.totalSteps - step) * view.tokPerStep;
        return `${(remTok / tps / 3600).toFixed(1)}h`;
      }
      return "—";
    }
    const raw = s[slot.metric];
    if (typeof raw !== "number") return "—";
    const fmt = slot.format || inferUnitForMetric(slot.metric);
    return fmtValue(raw, fmt, false);
  };

  return (
    <div class="kpi-strip">
      {header}
      <div class={`cards ${isSingleRun ? "single-run" : view.compactKpis ? "compact" : ""}`}>
        {runs.map((run) => {
          const idx = Math.max(0, allRuns.findIndex((r) => r.run_key === run.run_key));
          const color = getRunColor(run.run_key, idx, view.runColors);
          const isPinned = canCompare && view.baselineRunKey === run.run_key;
          const isHidden = view.hiddenRuns.includes(run.run_key);
          const label = view.runAliases[run.run_key] || run.name;
          const s = run.summary || {};

          let pct: number | null = null;
          if (typeof s["progress/pct_complete"] === "number") {
            pct = s["progress/pct_complete"] <= 1 ? s["progress/pct_complete"] * 100 : s["progress/pct_complete"];
          } else if (view.totalSteps && view.totalSteps > 0) {
            pct = Math.min(100, (100 * (run.last_step || 0)) / view.totalSteps);
          }

          let tokStr = "";
          if (typeof s["progress/tokens_billions"] === "number") {
            tokStr = `${s["progress/tokens_billions"].toFixed(2)}B tok`;
          } else if (typeof s["cumulative_tokens"] === "number") {
            tokStr = `${fmtTokens(s["cumulative_tokens"])} tok`;
          } else if (view.tokPerStep && view.tokPerStep > 0) {
            tokStr = `${fmtTokens((run.last_step || 0) * view.tokPerStep)} tok`;
          }

          return (
            <div
              key={run.run_key}
              class={`stat-card ${isPinned ? "pinned" : ""} ${isHidden ? "hidden-run" : ""}`}
              style={{ borderTopColor: color }}
            >
              <div class="stat-head">
                <div class="stat-name-wrap">
                  {!readOnly && onChangeColor ? (
                    <label title="Change run color" style={{ display: "inline-flex", cursor: "pointer", position: "relative" }}>
                      <span class="color-swatch" style={{ background: color }} />
                      <input
                        type="color"
                        value={color}
                        onInput={(e) => onChangeColor(run.run_key, (e.target as HTMLInputElement).value)}
                        style={{ position: "absolute", opacity: 0, width: 0, height: 0 }}
                      />
                    </label>
                  ) : (
                    <span class="color-swatch" style={{ background: color, cursor: "default" }} />
                  )}

                  {editingAlias === run.run_key ? (
                    <input
                      class="input"
                      style={{ padding: "1px 6px", fontSize: "12px", width: "160px" }}
                      value={aliasDraft}
                      autoFocus
                      onInput={(e) => setAliasDraft((e.target as HTMLInputElement).value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          onChangeAlias?.(run.run_key, aliasDraft.trim());
                          setEditingAlias(null);
                        } else if (e.key === "Escape") {
                          setEditingAlias(null);
                        }
                      }}
                      onBlur={() => {
                        onChangeAlias?.(run.run_key, aliasDraft.trim());
                        setEditingAlias(null);
                      }}
                    />
                  ) : (
                    <span
                      class="stat-name"
                      title={`${run.name} (${run.project}) · ${run.source === "tfevents" ? "read from TensorBoard files" : "logged with the LogLog SDK"} — double-click to rename`}
                      onDblClick={() => {
                        if (readOnly || !onChangeAlias) return;
                        setAliasDraft(label);
                        setEditingAlias(run.run_key);
                      }}
                    >
                      {label}
                    </span>
                  )}

                  {run.status === "running" && (
                    <span class="badge live" title="Still logging — values refresh automatically">
                      live
                    </span>
                  )}

                  {(pct !== null || tokStr) && isSingleRun && (
                    <span class="panel-sub" style={{ marginLeft: "4px" }}>
                      {[pct !== null ? `${pct.toFixed(1)}%` : "", tokStr].filter(Boolean).join(" · ")}
                    </span>
                  )}
                </div>

                <div class="stat-actions">
                  {canCompare && (
                    <button
                      class={`btn sm ${isPinned ? "active" : ""}`}
                      title={isPinned ? "Delta (Δ) panels compare every run against this one" : "Use as the baseline for delta (Δ) panels"}
                      aria-pressed={isPinned}
                      onClick={() => onPinBaseline(run.run_key)}
                    >
                      <Icon name={isPinned ? "starFilled" : "star"} size={12} />
                      {isPinned ? "Baseline" : "Set baseline"}
                    </button>
                  )}
                  {!readOnly && onToggleHidden && canCompare && (
                    <button
                      class="btn sm"
                      title={isHidden ? "Show run on charts" : "Hide run from charts"}
                      onClick={() => onToggleHidden(run.run_key)}
                    >
                      {isHidden ? "Show" : "Hide"}
                    </button>
                  )}
                  {!readOnly && onInspectRun && (
                    <button
                      class="btn sm"
                      title="Inspect code diff, env & artifacts"
                      onClick={() => onInspectRun(run.run_key)}
                    >
                      Inspect
                    </button>
                  )}
                </div>
              </div>

              {!isSingleRun && (pct !== null || tokStr) && (
                <div class="panel-sub" style={{ marginBottom: "6px", display: "flex", justifyContent: "space-between" }}>
                  <span>{pct !== null ? `${pct.toFixed(1)}% complete` : run.project}</span>
                  <span>{tokStr}</span>
                </div>
              )}

              <div class={`stat-grid ${isSingleRun ? "ribbon" : ""}`}>
                {view.kpiSlots.slice(0, view.compactKpis ? 3 : 6).map((slot) => (
                  <div key={slot.id}>
                    <span class="stat-label">{slot.label}</span>
                    <b>{formatSlotValue(run, slot)}</b>
                  </div>
                ))}
              </div>

              {pct !== null && (
                <div class="progress-bar">
                  <div class="progress-fill" style={{ width: `${Math.min(100, Math.max(0, pct))}%`, background: color }} />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
