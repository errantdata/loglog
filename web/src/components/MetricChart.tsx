import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import { getRunColor } from "../lib/colors";
import {
  applyEma,
  buildPublicationSvg,
  buildXYSeries,
  computeMatchedDelta,
  evaluateMetricExpression,
  fmtValue,
  fmtX,
  inferUnitForMetric,
  type XYPoint,
} from "../lib/math";
import type { AlertItem, DashboardViewConfig, PanelConfig, RunMeta, ScalarTuple, XMode } from "../lib/types";

const syncKey = uPlot.sync("loglog-sync");

interface ComputedSeries {
  label: string;
  color: string;
  dash?: number[];
  rawPts: XYPoint[];
  pts: XYPoint[];
  ghost?: boolean;
}

interface MetricChartProps {
  panel: PanelConfig;
  runs: RunMeta[];
  allRuns: RunMeta[];
  scalars: Record<string, Record<string, ScalarTuple[]>>;
  alerts: Record<string, AlertItem[]>;
  view: DashboardViewConfig;
  readOnly?: boolean;
  onEdit?: (panel: PanelConfig) => void;
  onUpdate?: (panel: PanelConfig) => void;
  onDuplicate?: (panel: PanelConfig) => void;
  onDelete?: (panelId: string) => void;
  onMove?: (panelId: string, dir: -1 | 1) => void;
}

function downloadBlob(filename: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function MetricChart({
  panel,
  runs,
  allRuns,
  scalars,
  alerts,
  view,
  readOnly = false,
  onEdit,
  onUpdate,
  onDuplicate,
  onDelete,
  onMove,
}: MetricChartProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const plotRef = useRef<uPlot | null>(null);
  const [width, setWidth] = useState(640);

  const effectiveXMode: XMode =
    panel.xModeOverride && panel.xModeOverride !== "inherit" ? panel.xModeOverride : view.xMode;
  const effectiveLogX =
    panel.xScaleOverride && panel.xScaleOverride !== "inherit"
      ? panel.xScaleOverride === "log"
      : view.logX;
  const effectiveLogY =
    panel.kind === "delta"
      ? false
      : panel.yScale === "inherit"
        ? view.logY
        : panel.yScale === "log";
  const effectiveSmooth =
    panel.smoothOverride !== undefined && panel.smoothOverride !== null
      ? panel.smoothOverride
      : view.smoothAlpha;
  const effectiveUnit =
    panel.unit && panel.unit !== "auto"
      ? panel.unit
      : panel.kind === "delta"
        ? "delta"
        : panel.metrics[0]
          ? inferUnitForMetric(panel.metrics[0])
          : "auto";
  const showZeroLine = Boolean(panel.zeroLine || panel.kind === "delta");

  const runIndexMap = useMemo(() => {
    const m = new Map<string, number>();
    allRuns.forEach((r, idx) => m.set(r.run_key, idx));
    return m;
  }, [allRuns]);

  const displayName = (r: RunMeta) => view.runAliases[r.run_key] || r.name;

  // Build plotted series list
  const { computedSeries, alertMarkers, baselineLabel } = useMemo(() => {
    const out: ComputedSeries[] = [];
    const baseRun =
      allRuns.find((r) => r.run_key === view.baselineRunKey) || runs[0] || null;
    const baseName = baseRun ? displayName(baseRun) : "";

    if (panel.kind === "delta") {
      const metric = panel.metrics[0];
      if (metric && baseRun) {
        const baseRaw = buildXYSeries(
          scalars[baseRun.run_key],
          metric,
          effectiveXMode,
          view.xMetric,
          view.tokPerStep
        );
        for (const r of runs) {
          if (r.run_key === baseRun.run_key) continue;
          const idx = runIndexMap.get(r.run_key) ?? 0;
          const color = getRunColor(r.run_key, idx, view.runColors);
          const rawRunPts = buildXYSeries(
            scalars[r.run_key],
            metric,
            effectiveXMode,
            view.xMetric,
            view.tokPerStep
          );
          const deltaRaw = computeMatchedDelta(rawRunPts, baseRaw);
          if (!deltaRaw.length) continue;
          const smoothed = applyEma(deltaRaw, effectiveSmooth);
          out.push({
            label: `${displayName(r)} − ${baseName}`,
            color,
            rawPts: deltaRaw,
            pts: smoothed,
          });
        }
      }
    } else if (panel.kind === "expression" && panel.expression) {
      for (const r of runs) {
        const idx = runIndexMap.get(r.run_key) ?? 0;
        const color = getRunColor(r.run_key, idx, view.runColors);
        const rawPts = evaluateMetricExpression(
          panel.expression,
          scalars[r.run_key],
          effectiveXMode,
          view.xMetric,
          view.tokPerStep
        );
        if (!rawPts.length) continue;
        const smoothed = applyEma(rawPts, effectiveSmooth);
        out.push({
          label: displayName(r),
          color,
          rawPts,
          pts: smoothed,
        });
      }
    } else {
      // Standard single or multi-metric overlay
      const multiMetric = panel.metrics.length > 1;
      const dashPatterns: (number[] | undefined)[] = [undefined, [6, 3], [2, 3], [8, 3, 2, 3]];
      for (let mIdx = 0; mIdx < panel.metrics.length; mIdx++) {
        const metric = panel.metrics[mIdx];
        for (const r of runs) {
          const idx = runIndexMap.get(r.run_key) ?? 0;
          const color = getRunColor(r.run_key, idx, view.runColors);
          const rawPts = buildXYSeries(
            scalars[r.run_key],
            metric,
            effectiveXMode,
            view.xMetric,
            view.tokPerStep
          );
          if (!rawPts.length) continue;
          const smoothed = applyEma(rawPts, effectiveSmooth);
          out.push({
            label: multiMetric ? `${displayName(r)} · ${metric}` : displayName(r),
            color,
            dash: multiMetric ? dashPatterns[mIdx % dashPatterns.length] : undefined,
            rawPts,
            pts: smoothed,
          });
        }
      }
    }

    // Collect alert markers mapped onto X coordinate
    const markers: { x: number; title: string; level: string; color: string }[] = [];
    for (const r of runs) {
      const rAlerts = alerts[r.run_key] || [];
      if (!rAlerts.length) continue;
      const idx = runIndexMap.get(r.run_key) ?? 0;
      const color = getRunColor(r.run_key, idx, view.runColors);
      for (const a of rAlerts) {
        const x =
          effectiveXMode === "tokens" && view.tokPerStep
            ? a.step * view.tokPerStep
            : a.step;
        markers.push({ x, title: `${displayName(r)}: ${a.title}`, level: a.level, color });
      }
    }

    return { computedSeries: out, alertMarkers: markers, baselineLabel: baseName };
  }, [
    panel.kind,
    panel.metrics,
    panel.expression,
    runs,
    allRuns,
    scalars,
    alerts,
    effectiveXMode,
    effectiveSmooth,
    view.xMetric,
    view.tokPerStep,
    view.baselineRunKey,
    view.runAliases,
    view.runColors,
    runIndexMap,
  ]);

  // Align into uPlot columnar arrays `[xs, y1, y2, ...]`
  const aligned = useMemo(() => {
    const includeGhost = effectiveSmooth > 0 && (panel.showRawGhost ?? view.showRawGhost);
    const expanded: ComputedSeries[] = [];
    for (const s of computedSeries) {
      if (includeGhost && s.rawPts.length > 1) {
        expanded.push({ ...s, pts: s.rawPts, ghost: true, label: `${s.label} (raw)` });
      }
      expanded.push(s);
    }

    // Filter domain safely for log scales
    const xSet = new Set<number>();
    const seriesMaps: Map<number, number>[] = [];

    for (const s of expanded) {
      const mp = new Map<number, number>();
      for (const p of s.pts) {
        if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
        if (effectiveLogX && p.x <= 0) continue;
        if (effectiveLogY && p.y <= 0) continue;
        xSet.add(p.x);
        mp.set(p.x, p.y);
      }
      seriesMaps.push(mp);
    }

    const xs = Array.from(xSet).sort((a, b) => a - b);
    if (xs.length === 0) {
      return { data: null as uPlot.AlignedData | null, expanded: [] as ComputedSeries[], yBounds: null as [number, number] | null };
    }

    let minY = Infinity;
    let maxY = -Infinity;
    const cols: (number | null)[][] = [xs];
    for (const mp of seriesMaps) {
      const col: (number | null)[] = new Array(xs.length);
      for (let i = 0; i < xs.length; i++) {
        const v = mp.get(xs[i]);
        if (v !== undefined) {
          col[i] = v;
          if (v < minY) minY = v;
          if (v > maxY) maxY = v;
        } else {
          col[i] = null;
        }
      }
      cols.push(col);
    }

    if (!Number.isFinite(minY) || !Number.isFinite(maxY)) {
      return { data: null as uPlot.AlignedData | null, expanded: [] as ComputedSeries[], yBounds: null as [number, number] | null };
    }

    let lo = panel.yMin !== undefined && panel.yMin !== null ? panel.yMin : minY;
    let hi = panel.yMax !== undefined && panel.yMax !== null ? panel.yMax : maxY;
    if (effectiveLogY) {
      lo = Math.max(1e-9, lo * 0.96);
      hi = Math.max(lo * 1.05, hi * 1.04);
    } else {
      const span = hi - lo;
      const pad = span > 0 ? span * 0.08 : Math.max(0.05, Math.abs(lo) * 0.1);
      if (panel.yMin === undefined || panel.yMin === null) lo -= pad;
      if (panel.yMax === undefined || panel.yMax === null) hi += pad;
    }

    return {
      data: cols as uPlot.AlignedData,
      expanded,
      yBounds: [lo, hi] as [number, number],
    };
  }, [
    computedSeries,
    effectiveLogX,
    effectiveLogY,
    effectiveSmooth,
    panel.showRawGhost,
    panel.yMin,
    panel.yMax,
    view.showRawGhost,
  ]);

  // Responsive ResizeObserver
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.floor(entry.contentRect.width);
        if (w > 120) setWidth(w);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Build / update uPlot instance
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    if (plotRef.current) {
      plotRef.current.destroy();
      plotRef.current = null;
    }
    if (!aligned.data || !aligned.expanded.length || !aligned.yBounds) return;

    const cs = getComputedStyle(document.documentElement);
    const mutedColor = cs.getPropertyValue("--muted").trim() || "#8b949e";
    const gridColor = cs.getPropertyValue("--grid-stroke").trim() || "rgba(48,54,61,0.72)";
    const borderColor = cs.getPropertyValue("--border").trim() || "#30363d";
    const [yLo, yHi] = aligned.yBounds;

    const uSeries: uPlot.Series[] = [
      {
        label: effectiveXMode === "tokens" ? "Tokens" : effectiveXMode === "wall" ? "Hours" : effectiveXMode === "metric" && view.xMetric ? view.xMetric : "Step",
        value: (_u, v) => (v == null ? "—" : fmtX(v, effectiveXMode, view.xMetric)),
      },
      ...aligned.expanded.map((s) => ({
        label: s.label,
        stroke: s.ghost ? `${s.color}38` : s.color,
        width: s.ghost ? 1 : 2.1,
        dash: s.dash,
        spanGaps: true,
        show: true,
        points: { show: !s.ghost && aligned.data![0].length <= 45, size: 5, fill: s.color },
        value: (_u: uPlot, v: number | null) =>
          s.ghost ? "" : fmtValue(v, effectiveUnit, false),
      })),
    ];

    const opts: uPlot.Options = {
      width: Math.max(260, width),
      height: panel.height || 260,
      cursor: {
        sync: { key: syncKey.key, setSeries: true },
        drag: { x: true, y: false, uni: 50 },
      },
      legend: {
        show: true,
        live: true,
      },
      scales: {
        x: {
          time: false,
          distr: effectiveLogX ? 3 : 1,
          range: (_u, dataMin, dataMax) => {
            if (!Number.isFinite(dataMin) || !Number.isFinite(dataMax)) return [1, 10];
            if (effectiveLogX) {
              const lo = Math.max(1e-9, dataMin);
              const hi = Math.max(lo * 1.1, dataMax * 1.04);
              return [lo, hi];
            }
            const span = dataMax - dataMin;
            return span > 0 ? [dataMin, dataMax + span * 0.02] : [dataMin - 1, dataMax + 1];
          },
        },
        y: {
          distr: effectiveLogY ? 3 : 1,
          range: () => [yLo, yHi],
        },
      },
      axes: [
        {
          stroke: mutedColor,
          font: "11px ui-monospace, SFMono-Regular, Menlo, monospace",
          grid: { stroke: gridColor, width: 1, dash: [2, 3] },
          ticks: { stroke: borderColor, width: 1, size: 4 },
          values: (_u, splits) => splits.map((v) => fmtX(v, effectiveXMode, view.xMetric)),
        },
        {
          stroke: mutedColor,
          size: 62,
          font: "11px ui-monospace, SFMono-Regular, Menlo, monospace",
          grid: { stroke: gridColor, width: 1, dash: [2, 3] },
          ticks: { stroke: borderColor, width: 1, size: 4 },
          values: (_u, splits) => splits.map((v) => fmtValue(v, effectiveUnit, true)),
        },
      ],
      series: uSeries,
      hooks: {
        draw: [
          (u) => {
            const ctx = u.ctx;
            const { left, top, width: bw, height: bh } = u.bbox;
            ctx.save();
            // Dashed zero reference line
            if (showZeroLine && !effectiveLogY) {
              const y0 = u.valToPos(0, "y", true);
              if (y0 >= top && y0 <= top + bh) {
                ctx.strokeStyle = mutedColor;
                ctx.lineWidth = 1.2 * devicePixelRatio;
                ctx.setLineDash([5 * devicePixelRatio, 3 * devicePixelRatio]);
                ctx.beginPath();
                ctx.moveTo(left, y0);
                ctx.lineTo(left + bw, y0);
                ctx.stroke();
              }
            }
            // Alert vertical event markers
            if (alertMarkers.length) {
              ctx.setLineDash([3 * devicePixelRatio, 3 * devicePixelRatio]);
              ctx.font = `${10 * devicePixelRatio}px ui-monospace, monospace`;
              for (const m of alertMarkers) {
                if (effectiveLogX && m.x <= 0) continue;
                const xp = u.valToPos(m.x, "x", true);
                if (xp < left || xp > left + bw) continue;
                ctx.strokeStyle = m.level === "ERROR" ? "#f85149" : m.level === "WARN" ? "#d29922" : m.color;
                ctx.lineWidth = 1.1 * devicePixelRatio;
                ctx.beginPath();
                ctx.moveTo(xp, top);
                ctx.lineTo(xp, top + bh);
                ctx.stroke();
                ctx.fillStyle = ctx.strokeStyle;
                ctx.fillText(`⚑ ${m.title.slice(0, 26)}`, xp + 4 * devicePixelRatio, top + 12 * devicePixelRatio);
              }
            }
            ctx.restore();
          },
        ],
      },
    };

    const plot = new uPlot(opts, aligned.data, el);
    plotRef.current = plot;
    return () => {
      plot.destroy();
      plotRef.current = null;
    };
  }, [
    aligned,
    width,
    panel.height,
    effectiveXMode,
    effectiveLogX,
    effectiveLogY,
    effectiveUnit,
    showZeroLine,
    alertMarkers,
    view.xMetric,
    view.theme,
  ]);

  const xAxisTitle =
    effectiveXMode === "tokens"
      ? "Tokens"
      : effectiveXMode === "wall"
        ? "Elapsed Hours"
        : effectiveXMode === "metric" && view.xMetric
          ? view.xMetric
          : "Step";

  const scaleBadge = `${effectiveLogX ? "Log-X" : "Lin-X"} · ${effectiveLogY ? "Log-Y" : "Lin-Y"}`;

  const exportPng = () => {
    const plot = plotRef.current;
    if (!plot) return;
    const srcCanvas = plot.ctx.canvas;
    const pad = 20 * devicePixelRatio;
    const headerH = 38 * devicePixelRatio;
    const out = document.createElement("canvas");
    out.width = srcCanvas.width + pad * 2;
    out.height = srcCanvas.height + headerH + pad;
    const ctx = out.getContext("2d")!;
    const cs = getComputedStyle(document.documentElement);
    ctx.fillStyle = cs.getPropertyValue("--card").trim() || "#161b22";
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.fillStyle = cs.getPropertyValue("--fg").trim() || "#e6edf3";
    ctx.font = `600 ${14 * devicePixelRatio}px -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.fillText(`${panel.title} (${scaleBadge})`, pad, 24 * devicePixelRatio);
    ctx.drawImage(srcCanvas, pad, headerH);
    out.toBlob((blob) => {
      if (blob) downloadBlob(`${panel.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.png`, blob);
    });
  };

  const exportSvg = () => {
    const svg = buildPublicationSvg({
      title: panel.title,
      subtitle: panel.subtitle || scaleBadge,
      xLabel: `${xAxisTitle}${effectiveLogX ? " (log scale)" : ""}`,
      yLabel: panel.kind === "delta" ? `Δ ${panel.metrics[0] || ""}` : panel.metrics.join(", ") || panel.expression || "",
      xMode: effectiveXMode,
      xMetric: view.xMetric,
      logX: effectiveLogX,
      logY: effectiveLogY,
      unit: effectiveUnit,
      zeroLine: showZeroLine,
      series: computedSeries.map((s) => ({ label: s.label, color: s.color, pts: s.pts })),
    });
    downloadBlob(
      `${panel.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.svg`,
      new Blob([svg], { type: "image/svg+xml;charset=utf-8" })
    );
  };

  const cycleWidth = () => {
    if (!onUpdate) return;
    const next: 4 | 6 | 12 = panel.colSpan === 12 ? 6 : panel.colSpan === 6 ? 4 : 12;
    onUpdate({ ...panel, colSpan: next });
  };

  return (
    <div class={`panel col-${panel.colSpan}`}>
      <div class="panel-head">
        <div class="panel-title-wrap">
          <div class="panel-title">
            <span>{panel.title}</span>
            <span class="badge">{scaleBadge}</span>
            {panel.kind === "delta" && baselineLabel && (
              <span class="badge pin">vs {baselineLabel}</span>
            )}
            {panel.kind === "expression" && panel.expression && (
              <span class="badge">fx: {panel.expression}</span>
            )}
          </div>
          {panel.subtitle && <div class="panel-sub">{panel.subtitle}</div>}
        </div>

        <div class="panel-tools">
          <button class="btn icon" title="Export PNG" onClick={exportPng}>PNG</button>
          <button class="btn icon" title="Export publication SVG" onClick={exportSvg}>SVG</button>
          {!readOnly && (
            <>
              <button class="btn icon" title="Cycle width (12 / 6 / 4 cols)" onClick={cycleWidth}>
                {panel.colSpan === 12 ? "Full" : panel.colSpan === 6 ? "½" : "⅓"}
              </button>
              {onMove && (
                <>
                  <button class="btn icon" title="Move earlier" onClick={() => onMove(panel.id, -1)}>←</button>
                  <button class="btn icon" title="Move later" onClick={() => onMove(panel.id, 1)}>→</button>
                </>
              )}
              {onEdit && <button class="btn icon" title="Customize panel" onClick={() => onEdit(panel)}>Edit</button>}
              {onDuplicate && <button class="btn icon" title="Duplicate panel" onClick={() => onDuplicate(panel)}>Dup</button>}
              {onDelete && <button class="btn icon danger" title="Remove panel" onClick={() => onDelete(panel.id)}>×</button>}
            </>
          )}
        </div>
      </div>

      {!aligned.data ? (
        <div class="chart-empty" style={{ height: `${panel.height || 260}px` }}>
          {panel.kind === "delta" && runs.length < 2
            ? "Pin a baseline and select at least 2 runs to view Matched-X Δ"
            : "No matching data points for current axis/filter"}
        </div>
      ) : (
        <div class="uplot-wrap" ref={hostRef} />
      )}
    </div>
  );
}
