import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import { getRunColor, getRunDash, toLightSeriesColor } from "../lib/colors";
import { useResolvedTheme } from "../lib/useResolvedTheme";
import { Icon } from "./Icons";
import { Menu, MenuItem, MenuLabel, MenuSegment, MenuSep } from "./Menu";
import { RangeScrubber } from "./RangeScrubber";
import {
  applyEma,
  buildPublicationSvg,
  buildXYSeries,
  computeMatchedDelta,
  evaluateMetricExpression,
  fmtValue,
  fmtXExact,
  fmtXTicks,
  fmtValueTicks,
  inferUnitForMetric,
  isFractionData,
  niceLogSplits,
  type XYPoint,
} from "../lib/math";
import {
  computeAnisotropicPinchFactors,
  computeAxisGutterZoom,
  computePanRange,
  computePinchRange,
  computeZoomRange,
  wheelDeltaToZoomFactor,
  type AxisRange,
} from "../lib/zoom";
import type { AlertItem, DashboardViewConfig, PanelConfig, RunMeta, ScalarTuple, XMode } from "../lib/types";

type ZoomAxes = "x" | "y" | "xy";
type InteractionMode = "pan" | "inspect" | "zoom";

interface TouchSelectRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface PlotBboxCss {
  left: number;
  top: number;
  width: number;
  height: number;
  totalW: number;
  totalH: number;
}

const syncRegistry = new Map<string, uPlot.SyncPubSub>();
function getSyncGroup(key: string): uPlot.SyncPubSub {
  let g = syncRegistry.get(key);
  if (!g) {
    g = uPlot.sync(key);
    syncRegistry.set(key, g);
  }
  return g;
}

const X_MODE_LABEL: Record<XMode, string> = { step: "step", tokens: "tokens", wall: "wall-clock", metric: "metric" };

interface ComputedSeries {
  id: string;
  label: string;
  subLabel?: string;
  color: string;
  dash?: number[];
  rawPts: XYPoint[];
  pts: XYPoint[];
  minY: number | null;
  maxY: number | null;
  lastY: number | null;
  ghost?: boolean;
  dimmed?: boolean;
}

interface SampledPoint {
  y: number;
  py: number; // CSS px relative to .u-over top
  exact: boolean;
}

interface HoverReadout {
  xVal: number;
  cursorLeft: number; // CSS px relative to .u-over left
  bboxLeft: number; // CSS px of .u-over inside .uplot
  bboxTop: number;
  bboxWidth: number;
  bboxHeight: number;
  isPointerInside: boolean;
  samples: Record<string, SampledPoint | null>;
  rawSamples: Record<string, SampledPoint | null>;
}

interface MetricChartProps {
  panel: PanelConfig;
  runs: RunMeta[];
  allRuns: RunMeta[];
  availableMetrics?: string[];
  scalars: Record<string, Record<string, ScalarTuple[]>>;
  alerts: Record<string, AlertItem[]>;
  view: DashboardViewConfig;
  readOnly?: boolean;
  onEdit?: (panel: PanelConfig) => void;
  onUpdate?: (panel: PanelConfig) => void;
  onPatch?: (patch: Partial<PanelConfig>) => void;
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

function LineSwatch({ color, dash, width = 20 }: { color: string; dash?: number[]; width?: number }) {
  return (
    <span class="legend-swatch" aria-hidden="true">
      <svg width={width} height="10" viewBox={`0 0 ${width} 10`}>
        <line
          x1="1"
          y1="5"
          x2={width - 1}
          y2="5"
          stroke={color}
          stroke-width="2.6"
          stroke-linecap="round"
          stroke-dasharray={dash ? dash.join(",") : undefined}
        />
        {!dash && <circle cx={width / 2} cy="5" r="2.2" fill={color} />}
      </svg>
    </span>
  );
}

function computeSeriesStats(pts: XYPoint[]): { minY: number | null; maxY: number | null; lastY: number | null } {
  if (!pts.length) return { minY: null, maxY: null, lastY: null };
  let mn = Infinity;
  let mx = -Infinity;
  for (const p of pts) {
    if (p.y < mn) mn = p.y;
    if (p.y > mx) mx = p.y;
  }
  return {
    minY: Number.isFinite(mn) ? mn : null,
    maxY: Number.isFinite(mx) ? mx : null,
    lastY: pts[pts.length - 1].y,
  };
}

function hexWithAlpha(color: string, alphaHex: string): string {
  if (color.startsWith("#") && color.length === 7) return `${color}${alphaHex}`;
  return color;
}

/**
 * Sample the EXACT Y value & canvas CSS pixel Y where the vertical cursor line at
 * `cursorLeft` (with data value `xAtCursor`) intersects the rendered curve `pts`.
 *
 * Guarantees the numeric readout ALWAYS matches the vertical crosshair's exact
 * intersection with the drawn line segment on Linear-X, Log-X, Linear-Y, and Log-Y!
 */
function sampleCurveAtCursor(
  u: uPlot,
  pts: XYPoint[],
  cursorLeft: number,
  xAtCursor: number,
  logX: boolean,
  logY: boolean
): SampledPoint | null {
  const n = pts.length;
  if (n === 0) return null;

  // Endpoint tolerance (3px) so hovering right on the first/last dot hits cleanly
  const first = pts[0];
  const last = pts[n - 1];
  if (xAtCursor <= first.x) {
    if ((logX && first.x <= 0) || (logY && first.y <= 0)) return null;
    const px = u.valToPos(first.x, "x");
    if (Math.abs(cursorLeft - px) <= 3.5) {
      const py = u.valToPos(first.y, "y");
      return Number.isFinite(py) ? { y: first.y, py, exact: true } : null;
    }
    return null;
  }
  if (xAtCursor >= last.x) {
    if ((logX && last.x <= 0) || (logY && last.y <= 0)) return null;
    const px = u.valToPos(last.x, "x");
    if (Math.abs(cursorLeft - px) <= 3.5) {
      const py = u.valToPos(last.y, "y");
      return Number.isFinite(py) ? { y: last.y, py, exact: true } : null;
    }
    return null;
  }

  // Binary search for bracketing segment pts[lo].x <= xAtCursor <= pts[hi].x
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (pts[mid].x <= xAtCursor) lo = mid;
    else hi = mid;
  }
  const p0 = pts[lo];
  const p1 = pts[hi];

  const px0 = u.valToPos(p0.x, "x");
  const px1 = u.valToPos(p1.x, "x");
  const py0 = u.valToPos(p0.y, "y");
  const py1 = u.valToPos(p1.y, "y");
  if (!Number.isFinite(px0) || !Number.isFinite(px1) || !Number.isFinite(py0) || !Number.isFinite(py1)) {
    return null;
  }

  // If cursor is within 2.5px of an actual logged point, report that exact logged point
  const d0 = Math.abs(cursorLeft - px0);
  const d1 = Math.abs(cursorLeft - px1);
  if (d0 <= 2.5 && d0 <= d1) {
    return { y: p0.y, py: py0, exact: true };
  }
  if (d1 <= 2.5 && d1 < d0) {
    return { y: p1.y, py: py1, exact: true };
  }

  // Exact pixel intersection along the straight canvas segment drawn between (px0, py0) and (px1, py1)
  const dx = px1 - px0;
  const t = Math.abs(dx) < 1e-9 ? 0 : Math.max(0, Math.min(1, (cursorLeft - px0) / dx));
  const py = py0 + t * (py1 - py0);
  const y = u.posToVal(py, "y");
  if (!Number.isFinite(y)) return null;
  return { y, py, exact: false };
}

export function MetricChart({
  panel,
  runs,
  allRuns,
  availableMetrics = [],
  scalars,
  alerts,
  view,
  readOnly = false,
  onEdit,
  onUpdate,
  onPatch,
  onDuplicate,
  onDelete,
  onMove,
}: MetricChartProps) {
  const panelElRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const gutterYRef = useRef<HTMLDivElement>(null);
  const gutterXRef = useRef<HTMLDivElement>(null);
  const plotRef = useRef<uPlot | null>(null);
  const expandedMetaRef = useRef<ComputedSeries[]>([]);
  const pointerInsideRef = useRef(false);
  const alignedRef = useRef<{
    data: uPlot.AlignedData | null;
    expanded: ComputedSeries[];
    filteredPtsById: Map<string, XYPoint[]>;
    filteredRawById: Map<string, XYPoint[]>;
    fullXRange: AxisRange | null;
    fullYRange: AxisRange | null;
  }>({
    data: null,
    expanded: [],
    filteredPtsById: new Map(),
    filteredRawById: new Map(),
    fullXRange: null,
    fullYRange: null,
  });
  const alertMarkersRef = useRef<{ x: number; title: string; level: string; color: string }[]>([]);
  const effectiveLogXRef = useRef(false);
  const effectiveLogYRef = useRef(false);
  const effectiveSmoothRef = useRef(0);
  const panelYMinRef = useRef<number | null | undefined>(panel.yMin);
  const panelYMaxRef = useRef<number | null | undefined>(panel.yMax);
  const zoomedXRef = useRef<AxisRange | null>(null);
  const zoomedYRef = useRef<AxisRange | null>(null);
  const isExplicitScaleRef = useRef(false);
  const lastCursorXRef = useRef<number | null>(null);
  const lastCursorTopRef = useRef<number>(20);
  const isUpdatingDataRef = useRef(false);
  const xDomainKeyRef = useRef("");
  const yLimitsKeyRef = useRef("");

  const isCoarsePointer =
    typeof window !== "undefined" && Boolean(window.matchMedia?.("(pointer: coarse)").matches);

  const [viewport, setViewport] = useState(() =>
    typeof window !== "undefined"
      ? { w: window.innerWidth, h: window.innerHeight }
      : { w: 1280, h: 800 }
  );
  const [width, setWidth] = useState(() =>
    typeof window !== "undefined" ? Math.max(220, Math.min(640, window.innerWidth - 40)) : 640
  );
  const [maxStageHeight, setMaxStageHeight] = useState(() =>
    typeof window !== "undefined" ? Math.max(260, window.innerHeight - 190) : 520
  );
  const [isMaximized, setIsMaximized] = useState(false);
  const [portraitTall, setPortraitTall] = useState(false);
  const [zoomAxes, setZoomAxes] = useState<ZoomAxes>("x");
  const [interactionMode, setInteractionMode] = useState<InteractionMode>("pan");
  const [inlineDragMode, setInlineDragMode] = useState<"pan" | "zoom">("pan");
  const [isPanning, setIsPanning] = useState(false);
  const [activeGutter, setActiveGutter] = useState<"x" | "y" | null>(null);
  const [plotBbox, setPlotBbox] = useState<PlotBboxCss | null>(null);
  const [touchSelect, setTouchSelect] = useState<TouchSelectRect | null>(null);
  const [mutedSeries, setMutedSeries] = useState<Record<string, boolean>>({});
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [showStatsTable, setShowStatsTable] = useState(false);
  const [hover, setHover] = useState<HoverReadout | null>(null);
  const [isZoomed, setIsZoomed] = useState(false);
  const [isYZoomed, setIsYZoomed] = useState(false);
  const [zoomXSnapshot, setZoomXSnapshot] = useState<AxisRange | null>(null);

  const isMaximizedRef = useRef(isMaximized);
  const zoomAxesRef = useRef(zoomAxes);
  const interactionModeRef = useRef(interactionMode);
  const inlineDragModeRef = useRef(inlineDragMode);
  isMaximizedRef.current = isMaximized;
  zoomAxesRef.current = zoomAxes;
  interactionModeRef.current = interactionMode;
  inlineDragModeRef.current = inlineDragMode;
  panelYMinRef.current = panel.yMin;
  panelYMaxRef.current = panel.yMax;

  const isCompact = width < 480;
  const isPortraitMax = isMaximized && viewport.h > viewport.w && viewport.w <= 820;
  const scrubberReserve = isMaximized ? 44 : 0;
  const availMaxH = Math.max(200, maxStageHeight - scrubberReserve);
  const effectiveHeight = isMaximized
    ? isPortraitMax && !portraitTall
      ? Math.round(Math.max(220, Math.min(availMaxH, width * 0.85)))
      : availMaxH
    : isCompact
      ? Math.min(panel.height || 260, 230)
      : panel.height || 260;

  const effectiveXMode: XMode =
    panel.xModeOverride && panel.xModeOverride !== "inherit" ? panel.xModeOverride : view.xMode;
  const effectiveXMetric: string | null =
    panel.xModeOverride === "metric"
      ? panel.xMetricOverride || view.xMetric
      : panel.xModeOverride && panel.xModeOverride !== "inherit"
        ? panel.xMetricOverride || view.xMetric
        : view.xMetric;

  const isXScaleOverridden = Boolean(panel.xScaleOverride && panel.xScaleOverride !== "inherit");
  const effectiveLogX = isXScaleOverridden ? panel.xScaleOverride === "log" : view.logX;
  const xScaleDiffersFromGlobal = effectiveLogX !== view.logX;

  const isYScaleOverridden = panel.kind !== "delta" && panel.yScale !== "inherit";
  const effectiveLogY =
    panel.kind === "delta"
      ? false
      : panel.yScale === "inherit"
        ? view.logY
        : panel.yScale === "log";
  const yScaleDiffersFromGlobal = panel.kind !== "delta" && effectiveLogY !== view.logY;
  const xAxisDiffersFromGlobal = Boolean(panel.xModeOverride && panel.xModeOverride !== "inherit");

  const isSmoothOverridden = panel.smoothOverride !== undefined && panel.smoothOverride !== null;
  const effectiveSmooth = isSmoothOverridden ? Number(panel.smoothOverride) : view.smoothAlpha;

  const effectiveUnit =
    panel.unit && panel.unit !== "auto"
      ? panel.unit
      : panel.kind === "delta"
        ? "delta"
        : panel.metrics[0]
          ? inferUnitForMetric(panel.metrics[0])
          : "auto";
  const showZeroLine = Boolean(panel.zeroLine || panel.kind === "delta");

  // Follows OS light/dark changes while the setting is "system" (canvas colours are baked in).
  const resolvedTheme = useResolvedTheme(view.theme);

  const runIndexMap = useMemo(() => {
    const m = new Map<string, number>();
    allRuns.forEach((r, idx) => m.set(r.run_key, idx));
    return m;
  }, [allRuns]);

  const displayName = (r: RunMeta) => view.runAliases[r.run_key] || r.name;

  const hiddenRunSet = useMemo(() => new Set(view.hiddenRuns || []), [view.hiddenRuns]);
  const dimDeselected = view.deselectedRunsDisplay === "dim";

  // Build plotted series list with clear labels + min/max/last stats
  const { computedSeries, alertMarkers, baselineLabel } = useMemo(() => {
    const out: ComputedSeries[] = [];
    const baseRun = allRuns.find((r) => r.run_key === view.baselineRunKey) || runs[0] || null;
    const baseName = baseRun ? displayName(baseRun) : "";

    if (panel.kind === "delta") {
      const metric = panel.metrics[0];
      if (metric && baseRun) {
        const baseRaw = buildXYSeries(
          scalars[baseRun.run_key],
          metric,
          effectiveXMode,
          effectiveXMetric,
          view.tokPerStep
        );
        for (const r of runs) {
          if (r.run_key === baseRun.run_key) continue;
          const idx = runIndexMap.get(r.run_key) ?? 0;
          const color = getRunColor(r.run_key, idx, view.runColors);
          const isDimmed = dimDeselected && hiddenRunSet.has(r.run_key);
          const rawRunPts = buildXYSeries(
            scalars[r.run_key],
            metric,
            effectiveXMode,
            effectiveXMetric,
            view.tokPerStep
          );
          const deltaRaw = computeMatchedDelta(rawRunPts, baseRaw);
          if (!deltaRaw.length) continue;
          const smoothed = applyEma(deltaRaw, effectiveSmooth);
          out.push({
            id: `${r.run_key}::delta`,
            label: `${displayName(r)} − ${baseName}`,
            subLabel: metric,
            color,
            dash: getRunDash(idx),
            rawPts: deltaRaw,
            pts: smoothed,
            dimmed: isDimmed,
            ...computeSeriesStats(smoothed),
          });
        }
      }
    } else if (panel.kind === "expression" && panel.expression) {
      for (const r of runs) {
        const idx = runIndexMap.get(r.run_key) ?? 0;
        const color = getRunColor(r.run_key, idx, view.runColors);
        const isDimmed = dimDeselected && hiddenRunSet.has(r.run_key);
        const rawPts = evaluateMetricExpression(
          panel.expression,
          scalars[r.run_key],
          effectiveXMode,
          effectiveXMetric,
          view.tokPerStep
        );
        if (!rawPts.length) continue;
        const smoothed = applyEma(rawPts, effectiveSmooth);
        out.push({
          id: `${r.run_key}::expr`,
          label: displayName(r),
          subLabel: panel.expression,
          color,
          dash: getRunDash(idx),
          rawPts,
          pts: smoothed,
          dimmed: isDimmed,
          ...computeSeriesStats(smoothed),
        });
      }
    } else {
      const multiMetric = panel.metrics.length > 1;
      const singleRunMultiMetric = runs.length === 1 && multiMetric;
      const singleRunSingleMetric = runs.length === 1 && !multiMetric;
      const dashPatterns: (number[] | undefined)[] = [undefined, [6, 3], [2, 3], [8, 3, 2, 3]];
      for (let mIdx = 0; mIdx < panel.metrics.length; mIdx++) {
        const metric = panel.metrics[mIdx];
        for (const r of runs) {
          const idx = runIndexMap.get(r.run_key) ?? 0;
          const color = singleRunMultiMetric
            ? getRunColor(`${r.run_key}::${metric}`, mIdx, {})
            : getRunColor(r.run_key, idx, view.runColors);
          const isDimmed = dimDeselected && hiddenRunSet.has(r.run_key);
          const rawPts = buildXYSeries(
            scalars[r.run_key],
            metric,
            effectiveXMode,
            effectiveXMetric,
            view.tokPerStep
          );
          if (!rawPts.length) continue;
          const smoothed = applyEma(rawPts, effectiveSmooth);
          out.push({
            id: `${r.run_key}::${metric}`,
            label: singleRunMultiMetric
              ? metric
              : singleRunSingleMetric
                ? metric
                : multiMetric
                  ? `${displayName(r)} · ${metric}`
                  : displayName(r),
            subLabel: undefined,
            color,
            // Dash is the secondary encoding for whatever varies besides hue:
            //  · several runs × several metrics → dash = metric (hue = run; past 8 runs hues repeat
            //    with the same dash, so such panels should be split — there's no third channel);
            //  · one run × several metrics → hue = metric, dash marks metrics 9+;
            //  · several runs × one metric → hue = run, dash marks runs 9+.
            dash: singleRunMultiMetric
              ? getRunDash(mIdx)
              : multiMetric
                ? dashPatterns[mIdx % dashPatterns.length]
                : getRunDash(idx),
            rawPts,
            pts: smoothed,
            dimmed: isDimmed,
            ...computeSeriesStats(smoothed),
          });
        }
      }
    }

    const markers: { x: number; title: string; level: string; color: string }[] = [];
    for (const r of runs) {
      if (dimDeselected && hiddenRunSet.has(r.run_key)) continue;
      const rAlerts = alerts[r.run_key] || [];
      if (!rAlerts.length) continue;
      const idx = runIndexMap.get(r.run_key) ?? 0;
      const color = getRunColor(r.run_key, idx, view.runColors);
      for (const a of rAlerts) {
        const x = effectiveXMode === "tokens" && view.tokPerStep ? a.step * view.tokPerStep : a.step;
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
    effectiveXMetric,
    effectiveSmooth,
    view.tokPerStep,
    view.baselineRunKey,
    view.runAliases,
    view.runColors,
    dimDeselected,
    hiddenRunSet,
    resolvedTheme, // run colours are stepped per (resolved) theme
    runIndexMap,
  ]);

  // Percent axes: whether the data is a 0–1 fraction is a property of the data, not the ticks.
  const pctFraction = useMemo(() => isFractionData(computedSeries), [computedSeries]);

  // Align into uPlot columnar arrays AND keep log-filtered sorted XY arrays per series for exact cursor sampling
  const aligned = useMemo(() => {
    const includeGhost = effectiveSmooth > 0 && (panel.showRawGhost ?? view.showRawGhost);
    const expandedDimmed: ComputedSeries[] = [];
    const expandedActive: ComputedSeries[] = [];
    const filteredPtsById = new Map<string, XYPoint[]>();
    const filteredRawById = new Map<string, XYPoint[]>();

    const filterValid = (pts: XYPoint[]) =>
      pts.filter(
        (p) =>
          Number.isFinite(p.x) &&
          Number.isFinite(p.y) &&
          (!effectiveLogX || p.x > 0) &&
          (!effectiveLogY || p.y > 0)
      );

    for (const s of computedSeries) {
      if (mutedSeries[s.id]) continue;
      const validPts = filterValid(s.pts);
      const validRaw = filterValid(s.rawPts);
      filteredPtsById.set(s.id, validPts);
      filteredRawById.set(s.id, validRaw);
      if (s.dimmed) {
        expandedDimmed.push({ ...s, pts: validPts });
      } else {
        if (includeGhost && validRaw.length > 1) {
          expandedActive.push({ ...s, id: `${s.id}::ghost`, pts: validRaw, ghost: true, label: `${s.label} (raw)` });
        }
        expandedActive.push({ ...s, pts: validPts });
      }
    }
    // Render dimmed (deselected) runs behind active selected curves so active curves stay crisp on top
    const expanded = [...expandedDimmed, ...expandedActive];

    const xSet = new Set<number>();
    const seriesMaps: Map<number, number>[] = [];

    let minYAll = Infinity;
    let maxYAll = -Infinity;
    for (const s of expanded) {
      const mp = new Map<number, number>();
      for (const p of s.pts) {
        xSet.add(p.x);
        mp.set(p.x, p.y);
        if (p.y < minYAll) minYAll = p.y;
        if (p.y > maxYAll) maxYAll = p.y;
      }
      seriesMaps.push(mp);
    }

    const xs = Array.from(xSet).sort((a, b) => a - b);
    if (xs.length === 0) {
      return {
        data: null as uPlot.AlignedData | null,
        expanded: [] as ComputedSeries[],
        filteredPtsById,
        filteredRawById,
        fullXRange: null as AxisRange | null,
        fullYRange: null as AxisRange | null,
      };
    }

    const cols: (number | null)[][] = [xs];
    for (const mp of seriesMaps) {
      const col: (number | null)[] = new Array(xs.length);
      for (let i = 0; i < xs.length; i++) {
        const v = mp.get(xs[i]);
        col[i] = v !== undefined ? v : null;
      }
      cols.push(col);
    }

    return {
      data: cols as uPlot.AlignedData,
      expanded,
      filteredPtsById,
      filteredRawById,
      fullXRange: [xs[0], xs[xs.length - 1]] as AxisRange,
      fullYRange:
        Number.isFinite(minYAll) && Number.isFinite(maxYAll)
          ? ([minYAll, maxYAll] as AxisRange)
          : null,
    };
  }, [
    computedSeries,
    mutedSeries,
    effectiveLogX,
    effectiveLogY,
    effectiveSmooth,
    panel.showRawGhost,
    view.showRawGhost,
  ]);

  expandedMetaRef.current = aligned.expanded;
  alignedRef.current = aligned;
  alertMarkersRef.current = alertMarkers;
  effectiveLogXRef.current = effectiveLogX;
  effectiveLogYRef.current = effectiveLogY;
  effectiveSmoothRef.current = effectiveSmooth;

  // Stable structural signature: new scalar points on existing runs keep this identical,
  // allowing in-place `plot.setData(...)` without destroying zoom or cursor position.
  const seriesStructureKey = useMemo(() => {
    if (!aligned.data || !aligned.expanded.length) return "";
    return aligned.expanded
      .map((s) => `${s.id}:${s.color}:${(s.dash || []).join(",")}:${s.ghost ? 1 : 0}:${s.dimmed ? 1 : 0}`)
      .join("|");
  }, [aligned.data, aligned.expanded]);

  const xDomainKey = `${effectiveXMode}:${effectiveXMode === "metric" ? effectiveXMetric || "" : ""}`;
  const yLimitsKey = `${panel.yMin ?? ""}:${panel.yMax ?? ""}`;

  const getDefaultXBounds = (rawRange: AxisRange | null, isLog: boolean): AxisRange | null => {
    if (!rawRange) return null;
    const [dataMin, dataMax] = rawRange;
    if (!Number.isFinite(dataMin) || !Number.isFinite(dataMax)) return [1, 10];
    if (isLog) {
      const lo = Math.max(1e-9, dataMin);
      const hi = Math.max(lo * 1.1, dataMax * 1.03);
      return [lo, hi];
    }
    const span = dataMax - dataMin;
    return span > 0 ? [dataMin, dataMax + span * 0.02] : [dataMin - 1, dataMax + 1];
  };

  const getDefaultYBounds = (
    rawMin: number | null | undefined,
    rawMax: number | null | undefined,
    isLog: boolean,
    fixedMin: number | null | undefined,
    fixedMax: number | null | undefined
  ): AxisRange => {
    const fallback = alignedRef.current.fullYRange;
    let lo =
      fixedMin !== undefined && fixedMin !== null
        ? fixedMin
        : rawMin !== undefined && rawMin !== null && Number.isFinite(rawMin)
          ? rawMin
          : fallback?.[0];
    let hi =
      fixedMax !== undefined && fixedMax !== null
        ? fixedMax
        : rawMax !== undefined && rawMax !== null && Number.isFinite(rawMax)
          ? rawMax
          : fallback?.[1];
    if (lo === undefined || hi === undefined || !Number.isFinite(lo) || !Number.isFinite(hi)) {
      return isLog ? [0.1, 10] : [0, 1];
    }
    if (isLog) {
      lo = Math.max(1e-9, lo * 0.92);
      hi = Math.max(lo * 1.1, hi * 1.08);
      return [lo, hi];
    }
    const span = hi - lo;
    const pad = span > 0 ? span * 0.08 : Math.max(0.02, Math.abs(lo) * 0.1 || 0.5);
    if (fixedMin === undefined || fixedMin === null) lo -= pad;
    if (fixedMax === undefined || fixedMax === null) hi += pad;
    return [lo, hi];
  };

  const getFullAxisBounds = (): { x: AxisRange | null; y: AxisRange | null } => {
    const cur = alignedRef.current;
    const x = getDefaultXBounds(cur.fullXRange, effectiveLogXRef.current);
    const y = cur.fullYRange
      ? getDefaultYBounds(
          cur.fullYRange[0],
          cur.fullYRange[1],
          effectiveLogYRef.current,
          panelYMinRef.current,
          panelYMaxRef.current
        )
      : null;
    return { x, y };
  };

  const computeAndSetHover = (u: uPlot, left: number, explicitX?: number) => {
    const dpr = devicePixelRatio || 1;
    const bboxLeft = u.bbox.left / dpr;
    const bboxTop = u.bbox.top / dpr;
    const bboxWidth = u.bbox.width / dpr;
    const bboxHeight = u.bbox.height / dpr;

    if (left == null || left < 0 || left > bboxWidth || bboxWidth <= 0) {
      lastCursorXRef.current = null;
      setHover(null);
      return;
    }

    const xAtCursor =
      explicitX !== undefined && Number.isFinite(explicitX) ? explicitX : u.posToVal(left, "x");
    if (!Number.isFinite(xAtCursor)) {
      lastCursorXRef.current = null;
      setHover(null);
      return;
    }

    lastCursorXRef.current = xAtCursor;
    if (u.cursor.top != null && u.cursor.top >= 0) {
      lastCursorTopRef.current = u.cursor.top;
    }

    const curAligned = alignedRef.current;
    const curLogX = effectiveLogXRef.current;
    const curLogY = effectiveLogYRef.current;
    const curSmooth = effectiveSmoothRef.current;

    const samples: Record<string, SampledPoint | null> = {};
    const rawSamples: Record<string, SampledPoint | null> = {};
    for (const [id, pts] of curAligned.filteredPtsById.entries()) {
      samples[id] = sampleCurveAtCursor(u, pts, left, xAtCursor, curLogX, curLogY);
    }
    if (curSmooth > 0) {
      for (const [id, rpts] of curAligned.filteredRawById.entries()) {
        rawSamples[id] = sampleCurveAtCursor(u, rpts, left, xAtCursor, curLogX, curLogY);
      }
    }

    setHover({
      xVal: xAtCursor,
      cursorLeft: left,
      bboxLeft,
      bboxTop,
      bboxWidth,
      bboxHeight,
      isPointerInside: pointerInsideRef.current,
      samples,
      rawSamples,
    });
  };

  const restoreCursorAtSavedX = (u: uPlot, savedX: number | null, savedTop: number) => {
    if (savedX === null || !Number.isFinite(savedX)) return;
    if (effectiveLogXRef.current && savedX <= 0) {
      lastCursorXRef.current = null;
      setHover(null);
      return;
    }
    const dpr = devicePixelRatio || 1;
    const bboxWidth = u.bbox.width / dpr;
    const newLeft = u.valToPos(savedX, "x");
    if (Number.isFinite(newLeft) && newLeft >= 0 && newLeft <= bboxWidth && bboxWidth > 0) {
      u.setCursor({ left: newLeft, top: savedTop }, false);
      computeAndSetHover(u, newLeft, savedX);
    } else {
      lastCursorXRef.current = null;
      setHover(null);
    }
  };

  const syncPlotBbox = (plot: uPlot) => {
    const dpr = devicePixelRatio || 1;
    const next: PlotBboxCss = {
      left: plot.bbox.left / dpr,
      top: plot.bbox.top / dpr,
      width: plot.bbox.width / dpr,
      height: plot.bbox.height / dpr,
      totalW: plot.width,
      totalH: plot.height,
    };
    setPlotBbox((prev) =>
      prev &&
      Math.abs(prev.left - next.left) < 0.5 &&
      Math.abs(prev.top - next.top) < 0.5 &&
      Math.abs(prev.width - next.width) < 0.5 &&
      Math.abs(prev.height - next.height) < 0.5 &&
      prev.totalW === next.totalW &&
      prev.totalH === next.totalH
        ? prev
        : next
    );
  };

  const applyZoomScales = (
    nextX: AxisRange | null | "keep",
    nextY: AxisRange | null | "keep"
  ) => {
    const plot = plotRef.current;
    const curAligned = alignedRef.current;
    if (!plot || !curAligned.fullXRange) return;

    const rawX = nextX === "keep" ? zoomedXRef.current : nextX;
    const rawY = nextY === "keep" ? zoomedYRef.current : nextY;

    const validX: AxisRange | null =
      rawX &&
      Number.isFinite(rawX[0]) &&
      Number.isFinite(rawX[1]) &&
      rawX[1] > rawX[0] &&
      (!effectiveLogXRef.current || rawX[0] > 0)
        ? rawX
        : null;
    const validY: AxisRange | null =
      rawY &&
      Number.isFinite(rawY[0]) &&
      Number.isFinite(rawY[1]) &&
      rawY[1] > rawY[0] &&
      (!effectiveLogYRef.current || rawY[0] > 0)
        ? rawY
        : null;

    zoomedXRef.current = validX;
    zoomedYRef.current = validY;

    const xTarget: AxisRange = validX ?? curAligned.fullXRange;

    isUpdatingDataRef.current = true;
    isExplicitScaleRef.current = Boolean(validX);
    try {
      plot.batch(() => {
        plot.setScale("x", { min: xTarget[0], max: xTarget[1] });
        if (validY) {
          plot.setScale("y", { min: validY[0], max: validY[1] });
        } else {
          // Force auto-fit Y to the visible X window
          plot.setScale("y", {
            min: null as unknown as number,
            max: null as unknown as number,
          });
        }
      });
      if (lastCursorXRef.current !== null) {
        const dpr = devicePixelRatio || 1;
        const bboxW = plot.bbox.width / dpr;
        const curLeft = plot.cursor.left;
        if (pointerInsideRef.current && curLeft != null && curLeft >= 0 && curLeft <= bboxW) {
          computeAndSetHover(plot, curLeft);
        } else {
          restoreCursorAtSavedX(plot, lastCursorXRef.current, lastCursorTopRef.current);
        }
      }
    } finally {
      isExplicitScaleRef.current = false;
      isUpdatingDataRef.current = false;
    }

    setIsZoomed(Boolean(validX || validY));
    setIsYZoomed(Boolean(validY));
    setZoomXSnapshot(validX ? [validX[0], validX[1]] : null);
  };

  const resetZoom = () => {
    applyZoomScales(null, null);
  };

  const fitY = () => {
    applyZoomScales("keep", null);
  };

  const zoomBy = (
    factor: number,
    anchorFracX: number,
    anchorFracY: number,
    axisOverride?: ZoomAxes
  ) => {
    const plot = plotRef.current;
    if (!plot) return;
    const curXMin = plot.scales.x.min;
    const curXMax = plot.scales.x.max;
    const curYMin = plot.scales.y.min;
    const curYMax = plot.scales.y.max;
    if (curXMin == null || curXMax == null || curYMin == null || curYMax == null) return;

    const bounds = getFullAxisBounds();
    if (!bounds.x) return;

    const targetAxes: ZoomAxes =
      axisOverride ?? (isMaximizedRef.current ? zoomAxesRef.current : "x");

    if (targetAxes === "y") {
      if (!bounds.y) return;
      const nextY = computeZoomRange(
        [curYMin, curYMax],
        bounds.y,
        factor,
        anchorFracY,
        effectiveLogYRef.current
      );
      applyZoomScales("keep", nextY);
      return;
    }

    const nextX = computeZoomRange(
      [curXMin, curXMax],
      bounds.x,
      factor,
      anchorFracX,
      effectiveLogXRef.current
    );

    let nextY: AxisRange | null | "keep";
    if (targetAxes === "xy" && bounds.y) {
      nextY = computeZoomRange(
        [curYMin, curYMax],
        bounds.y,
        factor,
        anchorFracY,
        effectiveLogYRef.current
      );
    } else if (zoomedYRef.current !== null) {
      // Preserve existing manual Y zoom when zooming X-only; clear both if zooming all the way out.
      nextY = nextX === null && factor > 1 ? null : "keep";
    } else {
      nextY = null;
    }

    applyZoomScales(nextX, nextY);
  };

  const panByStep = (dxFrac: number, dyFrac: number) => {
    const plot = plotRef.current;
    if (!plot) return;
    const curXMin = plot.scales.x.min;
    const curXMax = plot.scales.x.max;
    const curYMin = plot.scales.y.min;
    const curYMax = plot.scales.y.max;
    if (curXMin == null || curXMax == null || curYMin == null || curYMax == null) return;

    const bounds = getFullAxisBounds();
    const nextX: AxisRange | null | "keep" =
      dxFrac !== 0 && zoomedXRef.current !== null && bounds.x
        ? computePanRange([curXMin, curXMax], bounds.x, dxFrac, effectiveLogXRef.current)
        : "keep";
    const nextY: AxisRange | null | "keep" =
      dyFrac !== 0 && zoomedYRef.current !== null && bounds.y
        ? computePanRange([curYMin, curYMax], bounds.y, dyFrac, effectiveLogYRef.current)
        : zoomedYRef.current !== null
          ? "keep"
          : null;
    if (nextX === "keep" && nextY === "keep") return;
    applyZoomScales(nextX, nextY);
  };

  const stepZoom = (dir: "in" | "out") => {
    const plot = plotRef.current;
    const factor = dir === "in" ? 0.72 : 1 / 0.72;
    let anchorX = 0.5;
    if (plot && lastCursorXRef.current !== null) {
      const dpr = devicePixelRatio || 1;
      const bw = plot.bbox.width / dpr;
      const pos = plot.valToPos(lastCursorXRef.current, "x");
      if (Number.isFinite(pos) && bw > 0 && pos >= 0 && pos <= bw) {
        anchorX = pos / bw;
      }
    }
    zoomBy(factor, anchorX, 0.5);
  };

  const hasData = Boolean(aligned.data);

  // Track viewport size & portrait/landscape orientation changes
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    window.addEventListener("orientationchange", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("orientationchange", onResize);
    };
  }, []);

  // Responsive ResizeObserver on outer stage (zero feedback loop when portrait aspect is clamped)
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      const w = Math.floor(rect.width);
      if (w > 120) setWidth(w);
      if (isMaximizedRef.current) {
        const h = Math.floor(rect.height);
        if (h > 140) setMaxStageHeight(h);
      }
    };
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.floor(entry.contentRect.width);
        if (w > 120) setWidth(w);
        if (isMaximizedRef.current) {
          const h = Math.floor(entry.contentRect.height);
          if (h > 140) setMaxStageHeight(h);
        }
      }
    });
    ro.observe(el);
    const raf = requestAnimationFrame(measure);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [hasData, isMaximized]);

  // Body scroll lock + keyboard shortcuts (zoom, pan with arrows, Esc) while maximized
  useEffect(() => {
    if (!isMaximized) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      const isEditable =
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        Boolean((e.target as HTMLElement | null)?.isContentEditable);

      if (e.key === "Escape") {
        // Let modals or open menus close first before exiting maximized view.
        if (document.querySelector(".modal-backdrop")) return;
        if (panelElRef.current?.querySelector(".menu-pop")) return;
        setIsMaximized(false);
        return;
      }
      if (isEditable || e.metaKey || e.ctrlKey || e.altKey) return;
      const panStep = e.shiftKey ? 0.04 : 0.15;
      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        stepZoom("in");
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        stepZoom("out");
      } else if (e.key === "0" || e.key === "r" || e.key === "R") {
        e.preventDefault();
        resetZoom();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        panByStep(-panStep, 0);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        panByStep(panStep, 0);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        panByStep(0, panStep);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        panByStep(0, -panStep);
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [isMaximized]);

  // Non-passive wheel listeners on the X & Y axis gutters so scrolling over an axis rescales only that axis
  useEffect(() => {
    const gy = gutterYRef.current;
    const gx = gutterXRef.current;
    const onWheelY = (e: WheelEvent) => {
      const isPinch = Boolean(e.ctrlKey || e.metaKey);
      if (!isMaximizedRef.current && !isPinch) return;
      e.preventDefault();
      e.stopPropagation();
      const rect = gy!.getBoundingClientRect();
      const anchorY = rect.height > 0 ? 1 - (e.clientY - rect.top) / rect.height : 0.5;
      zoomBy(wheelDeltaToZoomFactor(e.deltaY, e.deltaMode, isPinch), 0.5, anchorY, "y");
    };
    const onWheelX = (e: WheelEvent) => {
      const isPinch = Boolean(e.ctrlKey || e.metaKey);
      if (!isMaximizedRef.current && !isPinch) return;
      e.preventDefault();
      e.stopPropagation();
      const rect = gx!.getBoundingClientRect();
      const anchorX = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0.5;
      zoomBy(wheelDeltaToZoomFactor(e.deltaY, e.deltaMode, isPinch), anchorX, 0.5, "x");
    };
    gy?.addEventListener("wheel", onWheelY, { passive: false });
    gx?.addEventListener("wheel", onWheelX, { passive: false });
    return () => {
      gy?.removeEventListener("wheel", onWheelY);
      gx?.removeEventListener("wheel", onWheelX);
    };
  }, [hasData, plotBbox !== null]);

  // Pointer-capture drag & double-tap/click handler for direct Y-axis & X-axis gutter rescaling
  const gutterLastTapRef = useRef<{ axis: "x" | "y"; time: number } | null>(null);
  const handleGutterPointerDown = (axis: "x" | "y", e: PointerEvent) => {
    // Keep inline mobile touch scrolling untouched; enable touch axis-gutter drag while maximized.
    if (e.pointerType === "touch" && !isMaximizedRef.current) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;

    const plot = plotRef.current;
    if (!plot) return;
    const curXMin = plot.scales.x.min;
    const curXMax = plot.scales.x.max;
    const curYMin = plot.scales.y.min;
    const curYMax = plot.scales.y.max;
    if (curXMin == null || curXMax == null || curYMin == null || curYMax == null) return;

    e.preventDefault();
    e.stopPropagation();

    const now = Date.now();
    if (
      gutterLastTapRef.current &&
      gutterLastTapRef.current.axis === axis &&
      now - gutterLastTapRef.current.time < 300
    ) {
      gutterLastTapRef.current = null;
      if (axis === "y") fitY();
      else applyZoomScales(null, "keep");
      return;
    }
    gutterLastTapRef.current = { axis, time: now };

    const target = e.currentTarget as HTMLElement;
    const rect = target.getBoundingClientRect();
    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const startX: AxisRange = [curXMin, curXMax];
    const startY: AxisRange = [curYMin, curYMax];
    const bounds = getFullAxisBounds();
    const pid = e.pointerId;

    setActiveGutter(axis);
    try {
      target.setPointerCapture(pid);
    } catch {
      // Ignore
    }

    const onMove = (me: PointerEvent) => {
      if (me.pointerId !== pid) return;
      me.preventDefault();
      if (axis === "y" && bounds.y) {
        // Drag UP (negative dy) stretches/zooms IN; drag DOWN compresses/zooms OUT
        const dy = me.clientY - startClientY;
        const nextY = computeAxisGutterZoom(
          startY,
          bounds.y,
          dy,
          rect.height,
          effectiveLogYRef.current,
          0.5
        );
        applyZoomScales("keep", nextY);
      } else if (axis === "x" && bounds.x) {
        // Drag RIGHT (positive dx) stretches/zooms IN; drag LEFT compresses/zooms OUT
        const dx = me.clientX - startClientX;
        const nextX = computeAxisGutterZoom(
          startX,
          bounds.x,
          -dx,
          rect.width,
          effectiveLogXRef.current,
          0.5
        );
        applyZoomScales(nextX, zoomedYRef.current !== null ? "keep" : null);
      }
    };

    const onEnd = (ue: PointerEvent) => {
      if (ue.pointerId !== pid) return;
      target.removeEventListener("pointermove", onMove);
      target.removeEventListener("pointerup", onEnd);
      target.removeEventListener("pointercancel", onEnd);
      setActiveGutter(null);
      try {
        target.releasePointerCapture(pid);
      } catch {
        // Ignore
      }
    };

    target.addEventListener("pointermove", onMove);
    target.addEventListener("pointerup", onEnd);
    target.addEventListener("pointercancel", onEnd);
  };

  // Build uPlot instance ONLY when structural options or series membership change
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;

    // Reset zoom & cursor only when the X-axis domain itself changes (e.g. Step -> Tokens).
    const domainChanged = xDomainKeyRef.current !== "" && xDomainKeyRef.current !== xDomainKey;
    xDomainKeyRef.current = xDomainKey;
    if (domainChanged) {
      zoomedXRef.current = null;
      zoomedYRef.current = null;
      lastCursorXRef.current = null;
      setIsZoomed(false);
      setIsYZoomed(false);
      setZoomXSnapshot(null);
      setHover(null);
    }

    // Clear manual Y zoom if the user explicitly edits panel Y axis limits.
    const yLimitsChanged = yLimitsKeyRef.current !== "" && yLimitsKeyRef.current !== yLimitsKey;
    yLimitsKeyRef.current = yLimitsKey;
    if (yLimitsChanged) {
      zoomedYRef.current = null;
      setIsYZoomed(false);
    }

    const savedZoomX = zoomedXRef.current;
    const savedZoomY = zoomedYRef.current;
    const savedX = lastCursorXRef.current;
    const savedTop = lastCursorTopRef.current;

    if (plotRef.current) {
      plotRef.current.destroy();
      plotRef.current = null;
    }

    const curAligned = alignedRef.current;
    if (!seriesStructureKey || !curAligned.data || !curAligned.expanded.length) {
      setIsZoomed(false);
      setIsYZoomed(false);
      setZoomXSnapshot(null);
      setPlotBbox(null);
      setHover(null);
      return;
    }

    const cs = getComputedStyle(document.documentElement);
    const mutedColor = cs.getPropertyValue("--muted").trim() || "#8b949e";
    const gridColor = cs.getPropertyValue("--grid-stroke").trim() || "rgba(48,54,61,0.65)";
    const borderColor = cs.getPropertyValue("--border").trim() || "#30363d";

    // Sync by EXACT DATA X-VALUE across all panels sharing the same X-axis domain!
    const syncGroup = getSyncGroup(`loglog-x:${xDomainKey}`);

    const dimmedStroke = hexWithAlpha(mutedColor, "66");

    const uSeries: uPlot.Series[] = [
      {},
      ...curAligned.expanded.map((s) => ({
        label: s.label,
        stroke: s.dimmed ? dimmedStroke : s.ghost ? hexWithAlpha(s.color, "36") : s.color,
        width: s.ghost ? 1 : s.dimmed ? 1.3 : 2.1,
        dash: s.dimmed ? (s.dash ?? [4, 4]) : s.dash,
        spanGaps: true,
        show: true,
        points: {
          show: (u: uPlot) => !s.ghost && !s.dimmed && u.data[0].length <= 45,
          size: 5,
          fill: s.color,
        },
      })),
    ];

    const axisFont = isCompact
      ? "10px ui-monospace, SFMono-Regular, Menlo, monospace"
      : "11px ui-monospace, SFMono-Regular, Menlo, monospace";

    const hasSavedZoom = Boolean(savedZoomX || savedZoomY);
    const wantMouseBoxZoom =
      !isCoarsePointer &&
      (isMaximizedRef.current
        ? interactionModeRef.current === "zoom" || (interactionModeRef.current === "pan" && !hasSavedZoom)
        : !hasSavedZoom || inlineDragModeRef.current === "zoom");

    const opts: uPlot.Options = {
      width: Math.max(200, width),
      height: effectiveHeight,
      padding: isCompact ? [10, 8, 4, 0] : undefined,
      cursor: {
        // Hide uPlot's snapped hollow cursor points; we draw exact intersection dots on the vertical line!
        points: { show: false },
        sync: {
          key: syncGroup.key,
          setSeries: false,
          scales: ["x", null],
          filters: {
            pub: () => !isMaximizedRef.current,
            sub: () => !isMaximizedRef.current,
          },
        },
        // Box selection handled via hooks.setSelect so X & Y coords are mapped atomically before either scale mutates.
        drag: {
          setScale: false,
          x: wantMouseBoxZoom && (!isMaximizedRef.current || zoomAxesRef.current !== "y"),
          y: wantMouseBoxZoom && isMaximizedRef.current && (zoomAxesRef.current === "xy" || zoomAxesRef.current === "y"),
          dist: 8,
        },
      },
      legend: { show: false },
      scales: {
        x: {
          time: false,
          distr: effectiveLogX ? 3 : 1,
          range: (_u, dataMin, dataMax) => {
            if (!Number.isFinite(dataMin) || !Number.isFinite(dataMax)) return [1, 10];
            if (isExplicitScaleRef.current) {
              const lo = effectiveLogX ? Math.max(1e-9, dataMin) : dataMin;
              const hi = Math.max(lo + (effectiveLogX ? lo * 1e-6 : 1e-12), dataMax);
              return [lo, hi];
            }
            return getDefaultXBounds([dataMin, dataMax], effectiveLogX) ?? [1, 10];
          },
        },
        y: {
          distr: effectiveLogY ? 3 : 1,
          auto: (_u, viaAutoScaleX) => {
            if (isUpdatingDataRef.current) return zoomedYRef.current === null;
            if (viaAutoScaleX) {
              zoomedYRef.current = null;
              return true;
            }
            return zoomedYRef.current === null;
          },
          range: (_u, dataMin, dataMax) =>
            getDefaultYBounds(dataMin, dataMax, effectiveLogY, panel.yMin, panel.yMax),
        },
      },
      axes: [
        {
          stroke: mutedColor,
          font: axisFont,
          grid: { stroke: gridColor, width: 1, dash: [2, 3] },
          ticks: { stroke: borderColor, width: 1, size: 4 },
          space: isCompact ? 46 : 64,
          splits: effectiveLogX ? (_u, _axisIdx, min, max) => niceLogSplits(min, max, isCompact ? 4 : 7) : undefined,
          values: (_u, splits) => fmtXTicks(splits, effectiveXMode, effectiveXMetric),
        },
        {
          stroke: mutedColor,
          size: isCompact ? 46 : 66,
          font: axisFont,
          grid: { stroke: gridColor, width: 1, dash: [2, 3] },
          ticks: { stroke: borderColor, width: 1, size: 4 },
          splits: effectiveLogY ? (_u, _axisIdx, min, max) => niceLogSplits(min, max, isCompact ? 5 : 6) : undefined,
          values: (_u, splits) => fmtValueTicks(splits, effectiveUnit, effectiveLogY, pctFraction),
        },
      ],
      series: uSeries,
      hooks: {
        setCursor: [
          (u) => {
            if (isUpdatingDataRef.current) return;
            computeAndSetHover(u, u.cursor.left ?? -1);
          },
        ],
        setSelect: [
          (u) => {
            const { left, top, width: sw, height: sh } = u.select;
            if (sw <= 0 && sh <= 0) return;
            const dpr = devicePixelRatio || 1;
            const bw = u.bbox.width / dpr;
            const bh = u.bbox.height / dpr;
            const modeAxes: ZoomAxes = isMaximizedRef.current ? zoomAxesRef.current : "x";
            const hasX = modeAxes !== "y" && sw >= 6 && bw > 0;
            const hasY = (modeAxes === "xy" || modeAxes === "y") && sh >= 6 && bh > 0;
            const x0 = hasX ? u.posToVal(left, "x") : null;
            const x1 = hasX ? u.posToVal(left + sw, "x") : null;
            const y0 = hasY ? u.posToVal(top + sh, "y") : null;
            const y1 = hasY ? u.posToVal(top, "y") : null;
            u.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false);
            if (x0 !== null && x1 !== null && x1 > x0) {
              const nextY: AxisRange | null | "keep" =
                y0 !== null && y1 !== null && y1 > y0
                  ? [y0, y1]
                  : modeAxes === "xy"
                    ? "keep"
                    : zoomedYRef.current !== null
                      ? "keep"
                      : null;
              applyZoomScales([x0, x1], nextY);
            } else if (y0 !== null && y1 !== null && y1 > y0) {
              applyZoomScales("keep", [y0, y1]);
            }
          },
        ],
        setScale: [
          (u, key) => {
            if (isUpdatingDataRef.current) return;
            const fullRange = alignedRef.current.fullXRange;
            if (key === "x" && fullRange) {
              const [fMin, fMax] = fullRange;
              const curMin = u.scales.x.min ?? fMin;
              const curMax = u.scales.x.max ?? fMax;
              const fullSpan = Math.max(1e-9, fMax - fMin);
              const curSpan = Math.max(0, curMax - curMin);
              const zoomedX = curSpan < fullSpan * 0.96;
              zoomedXRef.current = zoomedX ? [curMin, curMax] : null;
              setZoomXSnapshot(zoomedX ? [curMin, curMax] : null);
              setIsZoomed(zoomedX || zoomedYRef.current !== null);
              setIsYZoomed(zoomedYRef.current !== null);
            } else if (key === "y" && zoomedYRef.current === null) {
              setIsYZoomed(false);
              setIsZoomed(zoomedXRef.current !== null);
            }
          },
        ],
        draw: [
          (u) => {
            const ctx = u.ctx;
            const { left, top, width: bw, height: bh } = u.bbox;
            ctx.save();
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
            const markers = alertMarkersRef.current;
            if (markers.length) {
              ctx.setLineDash([3 * devicePixelRatio, 3 * devicePixelRatio]);
              ctx.font = `${10 * devicePixelRatio}px ui-monospace, monospace`;
              for (const m of markers) {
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

    const validSavedX =
      savedZoomX &&
      savedZoomX[1] > savedZoomX[0] &&
      (!effectiveLogX || savedZoomX[0] > 0)
        ? savedZoomX
        : null;
    const validSavedY =
      savedZoomY &&
      savedZoomY[1] > savedZoomY[0] &&
      (!effectiveLogY || savedZoomY[0] > 0)
        ? savedZoomY
        : null;

    isUpdatingDataRef.current = true;
    const plot = new uPlot(opts, curAligned.data, el);
    plotRef.current = plot;
    try {
      zoomedXRef.current = validSavedX;
      zoomedYRef.current = validSavedY;
      if (validSavedX || validSavedY) {
        isExplicitScaleRef.current = Boolean(validSavedX);
        plot.batch(() => {
          if (validSavedX) plot.setScale("x", { min: validSavedX[0], max: validSavedX[1] });
          if (validSavedY) plot.setScale("y", { min: validSavedY[0], max: validSavedY[1] });
        });
        isExplicitScaleRef.current = false;
        setIsZoomed(true);
        setIsYZoomed(Boolean(validSavedY));
        setZoomXSnapshot(validSavedX ? [validSavedX[0], validSavedX[1]] : null);
      } else {
        setIsZoomed(false);
        setIsYZoomed(false);
        setZoomXSnapshot(null);
      }
      if (savedX !== null) {
        restoreCursorAtSavedX(plot, savedX, savedTop);
      }
      syncPlotBbox(plot);
    } finally {
      isExplicitScaleRef.current = false;
      isUpdatingDataRef.current = false;
    }

    // Native dynamic wheel zoom, smart desktop drag-pan/box-zoom, and anisotropic mobile pinch/pan
    const over = plot.over;

    const onWheel = (e: WheelEvent) => {
      const isPinch = Boolean(e.ctrlKey || e.metaKey);
      if (!isMaximizedRef.current && !isPinch) return;
      e.preventDefault();
      const rect = over.getBoundingClientRect();
      const anchorX = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0.5;
      const anchorY = rect.height > 0 ? 1 - (e.clientY - rect.top) / rect.height : 0.5;
      const factor = wheelDeltaToZoomFactor(e.deltaY, e.deltaMode, isPinch);
      zoomBy(factor, anchorX, anchorY);
    };

    let activePanCleanup: (() => void) | null = null;
    const onMouseDownCapture = (e: MouseEvent) => {
      const hasAnyZoom = zoomedXRef.current !== null || zoomedYRef.current !== null;
      const inMax = isMaximizedRef.current;
      const mode = interactionModeRef.current;

      // Determine whether this left/middle drag should pan vs box-zoom:
      //  - Middle-click always pans.
      //  - In Pan mode (maximized OR zoomed inline): left-drag pans when zoomed, Shift+drag box-zooms.
      //  - In Box mode: left-drag box-zooms, Shift+drag pans.
      let wantPan = e.button === 1;
      let forceShiftBoxZoom = false;
      if (e.button === 0) {
        if (inMax) {
          if (mode === "pan") {
            if (hasAnyZoom && !e.shiftKey) wantPan = true;
            else if (hasAnyZoom && e.shiftKey) forceShiftBoxZoom = true;
          } else if (mode === "zoom") {
            if (e.shiftKey && hasAnyZoom) wantPan = true;
          }
        } else if (hasAnyZoom) {
          if (inlineDragModeRef.current === "pan") {
            if (!e.shiftKey) wantPan = true;
            else forceShiftBoxZoom = true;
          } else if (e.shiftKey) {
            wantPan = true;
          }
        }
      }

      if (forceShiftBoxZoom && plot.cursor.drag) {
        // Temporarily enable uPlot box-drag for this Shift+drag gesture and restore on release
        const prevX = plot.cursor.drag.x;
        const prevY = plot.cursor.drag.y;
        plot.cursor.drag.x = !inMax || zoomAxesRef.current !== "y";
        plot.cursor.drag.y = inMax && (zoomAxesRef.current === "xy" || zoomAxesRef.current === "y");
        window.addEventListener(
          "mouseup",
          () => {
            if (plot.cursor.drag) {
              plot.cursor.drag.x = prevX;
              plot.cursor.drag.y = prevY;
            }
          },
          { once: true }
        );
        return;
      }

      if (!wantPan) return;

      e.preventDefault();
      e.stopImmediatePropagation();

      const curXMin = plot.scales.x.min;
      const curXMax = plot.scales.x.max;
      const curYMin = plot.scales.y.min;
      const curYMax = plot.scales.y.max;
      if (curXMin == null || curXMax == null || curYMin == null || curYMax == null) return;

      const startClientX = e.clientX;
      const startClientY = e.clientY;
      const startX: AxisRange = [curXMin, curXMax];
      const startY: AxisRange = [curYMin, curYMax];
      const rect = over.getBoundingClientRect();
      const bounds = getFullAxisBounds();
      const hadZoomX = zoomedXRef.current !== null;
      const hadZoomY = zoomedYRef.current !== null;

      setIsPanning(true);

      const onWinMove = (me: MouseEvent) => {
        if (!hadZoomX && !hadZoomY) return;
        const dxFrac = rect.width > 0 ? -(me.clientX - startClientX) / rect.width : 0;
        const dyFrac = rect.height > 0 ? (me.clientY - startClientY) / rect.height : 0;
        const nextX = hadZoomX && bounds.x ? computePanRange(startX, bounds.x, dxFrac, effectiveLogXRef.current) : null;
        const nextY: AxisRange | null | "keep" =
          hadZoomY && bounds.y
            ? computePanRange(startY, bounds.y, dyFrac, effectiveLogYRef.current)
            : null;
        applyZoomScales(nextX, nextY);
      };

      const finishPan = () => {
        window.removeEventListener("mousemove", onWinMove);
        window.removeEventListener("mouseup", finishPan);
        activePanCleanup = null;
        setIsPanning(false);
      };

      activePanCleanup = finishPan;
      window.addEventListener("mousemove", onWinMove);
      window.addEventListener("mouseup", finishPan);
    };

    type TouchGesture =
      | { kind: "none" }
      | {
          kind: "pinch";
          startMidX: number;
          startMidY: number;
          startDx: number;
          startDy: number;
          startDist: number;
          startX: AxisRange;
          startY: AxisRange;
          rect: DOMRect;
        }
      | {
          kind: "one";
          mode: InteractionMode;
          startClientX: number;
          startClientY: number;
          startX: AxisRange;
          startY: AxisRange;
          hadZoomX: boolean;
          hadZoomY: boolean;
          rect: DOMRect;
          moved: boolean;
          box: { left: number; top: number; width: number; height: number } | null;
        }
      | { kind: "cooldown" };

    let gesture: TouchGesture = { kind: "none" };
    let lastTapTime = 0;
    let lastTapX = 0;
    let lastTapY = 0;

    const beginPinch = (touches: TouchList) => {
      const curXMin = plot.scales.x.min;
      const curXMax = plot.scales.x.max;
      const curYMin = plot.scales.y.min;
      const curYMax = plot.scales.y.max;
      if (curXMin == null || curXMax == null || curYMin == null || curYMax == null) {
        gesture = { kind: "cooldown" };
        return;
      }
      const t0 = touches[0];
      const t1 = touches[1];
      const startDx = t1.clientX - t0.clientX;
      const startDy = t1.clientY - t0.clientY;
      setTouchSelect(null);
      gesture = {
        kind: "pinch",
        startMidX: (t0.clientX + t1.clientX) / 2,
        startMidY: (t0.clientY + t1.clientY) / 2,
        startDx,
        startDy,
        startDist: Math.max(24, Math.hypot(startDx, startDy)),
        startX: [curXMin, curXMax],
        startY: [curYMin, curYMax],
        rect: over.getBoundingClientRect(),
      };
    };

    const onTouchStart = (e: TouchEvent) => {
      if (!isMaximizedRef.current) return;
      if (e.touches.length === 2) {
        e.preventDefault();
        beginPinch(e.touches);
        return;
      }
      if (e.touches.length === 1 && gesture.kind === "none") {
        e.preventDefault();
        const t = e.touches[0];
        const rect = over.getBoundingClientRect();
        const curXMin = plot.scales.x.min;
        const curXMax = plot.scales.x.max;
        const curYMin = plot.scales.y.min;
        const curYMax = plot.scales.y.max;
        if (curXMin == null || curXMax == null || curYMin == null || curYMax == null) return;
        const mode = interactionModeRef.current;
        const hadZoomX = zoomedXRef.current !== null;
        const hadZoomY = zoomedYRef.current !== null;
        gesture = {
          kind: "one",
          mode,
          startClientX: t.clientX,
          startClientY: t.clientY,
          startX: [curXMin, curXMax],
          startY: [curYMin, curYMax],
          hadZoomX,
          hadZoomY,
          rect,
          moved: false,
          box: null,
        };
        if (mode === "inspect" || (mode === "pan" && !hadZoomX && !hadZoomY)) {
          const lx = Math.max(0, Math.min(rect.width, t.clientX - rect.left));
          const ly = Math.max(0, Math.min(rect.height, t.clientY - rect.top));
          plot.setCursor({ left: lx, top: ly }, true);
        }
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!isMaximizedRef.current) return;
      if (e.touches.length === 2) {
        e.preventDefault();
        if (gesture.kind !== "pinch") {
          beginPinch(e.touches);
          return;
        }
        const t0 = e.touches[0];
        const t1 = e.touches[1];
        const curMidX = (t0.clientX + t1.clientX) / 2;
        const curMidY = (t0.clientY + t1.clientY) / 2;
        const curDx = t1.clientX - t0.clientX;
        const curDy = t1.clientY - t0.clientY;
        const curDist = Math.max(24, Math.hypot(curDx, curDy));
        const isoFactor = gesture.startDist / curDist;
        const { rect } = gesture;
        const bounds = getFullAxisBounds();
        if (!bounds.x) return;

        const modeAxes = zoomAxesRef.current;
        const startMidFracX = rect.width > 0 ? (gesture.startMidX - rect.left) / rect.width : 0.5;
        const curMidFracX = rect.width > 0 ? (curMidX - rect.left) / rect.width : 0.5;
        const startMidFracY = rect.height > 0 ? 1 - (gesture.startMidY - rect.top) / rect.height : 0.5;
        const curMidFracY = rect.height > 0 ? 1 - (curMidY - rect.top) / rect.height : 0.5;

        if (modeAxes === "y") {
          if (!bounds.y) return;
          const nextY = computePinchRange(
            gesture.startY,
            bounds.y,
            startMidFracY,
            curMidFracY,
            isoFactor,
            effectiveLogYRef.current
          );
          // Allow simultaneous horizontal 2-finger pan if X is already zoomed
          const nextX: AxisRange | null | "keep" =
            zoomedXRef.current !== null
              ? computePinchRange(gesture.startX, bounds.x, startMidFracX, curMidFracX, 1, effectiveLogXRef.current)
              : null;
          applyZoomScales(nextX, nextY);
          return;
        }

        if (modeAxes === "xy" && bounds.y) {
          const { factorX, factorY } = computeAnisotropicPinchFactors(
            gesture.startDx,
            gesture.startDy,
            curDx,
            curDy
          );
          const nextX = computePinchRange(
            gesture.startX,
            bounds.x,
            startMidFracX,
            curMidFracX,
            factorX,
            effectiveLogXRef.current
          );
          const nextY =
            factorY !== 1 || zoomedYRef.current !== null
              ? computePinchRange(
                  gesture.startY,
                  bounds.y,
                  startMidFracY,
                  curMidFracY,
                  factorY,
                  effectiveLogYRef.current
                )
              : null;
          applyZoomScales(nextX, nextY);
          return;
        }

        // Default X mode: pinch rescales X and pans X smoothly; Y auto-refits unless manually zoomed
        const nextX = computePinchRange(
          gesture.startX,
          bounds.x,
          startMidFracX,
          curMidFracX,
          isoFactor,
          effectiveLogXRef.current
        );
        const nextY: AxisRange | null | "keep" =
          zoomedYRef.current !== null ? (nextX === null && isoFactor > 1 ? null : "keep") : null;
        applyZoomScales(nextX, nextY);
        return;
      }

      if (e.touches.length === 1 && gesture.kind === "one") {
        e.preventDefault();
        const t = e.touches[0];
        const { rect, mode } = gesture;
        const moveDist = Math.hypot(t.clientX - gesture.startClientX, t.clientY - gesture.startClientY);
        if (moveDist > 6) gesture.moved = true;

        if (mode === "inspect" || (mode === "pan" && !gesture.hadZoomX && !gesture.hadZoomY)) {
          // Inspect mode (or unzoomed Pan mode): scrub precision comparison crosshair smoothly
          const lx = Math.max(0, Math.min(rect.width, t.clientX - rect.left));
          const ly = Math.max(0, Math.min(rect.height, t.clientY - rect.top));
          plot.setCursor({ left: lx, top: ly }, true);
        } else if (mode === "pan") {
          const bounds = getFullAxisBounds();
          const dxFrac = rect.width > 0 ? -(t.clientX - gesture.startClientX) / rect.width : 0;
          const dyFrac = rect.height > 0 ? (t.clientY - gesture.startClientY) / rect.height : 0;
          const nextX =
            gesture.hadZoomX && bounds.x
              ? computePanRange(gesture.startX, bounds.x, dxFrac, effectiveLogXRef.current)
              : null;
          const nextY: AxisRange | null | "keep" =
            gesture.hadZoomY && bounds.y
              ? computePanRange(gesture.startY, bounds.y, dyFrac, effectiveLogYRef.current)
              : null;
          applyZoomScales(nextX, nextY);
        } else if (mode === "zoom" && gesture.moved) {
          const modeAxes = zoomAxesRef.current;
          const sx = Math.max(0, Math.min(rect.width, gesture.startClientX - rect.left));
          const sy = Math.max(0, Math.min(rect.height, gesture.startClientY - rect.top));
          const cx = Math.max(0, Math.min(rect.width, t.clientX - rect.left));
          const cy = Math.max(0, Math.min(rect.height, t.clientY - rect.top));
          const selLeft = modeAxes === "y" ? 0 : Math.min(sx, cx);
          const selW = modeAxes === "y" ? rect.width : Math.abs(cx - sx);
          const selTop = modeAxes === "x" ? 0 : Math.min(sy, cy);
          const selH = modeAxes === "x" ? rect.height : Math.abs(cy - sy);
          gesture.box = { left: selLeft, top: selTop, width: selW, height: selH };
          const dpr = devicePixelRatio || 1;
          setTouchSelect({
            left: plot.bbox.left / dpr + selLeft,
            top: plot.bbox.top / dpr + selTop,
            width: selW,
            height: selH,
          });
        }
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (!isMaximizedRef.current) return;
      if (gesture.kind === "pinch") {
        gesture = e.touches.length === 0 ? { kind: "none" } : { kind: "cooldown" };
        return;
      }
      if (gesture.kind === "one" && e.touches.length === 0) {
        const g = gesture;
        gesture = { kind: "none" };
        setTouchSelect(null);

        if (g.mode === "zoom" && g.box) {
          const modeAxes = zoomAxesRef.current;
          const hasX = modeAxes !== "y" && g.box.width >= 12;
          const hasY = (modeAxes === "xy" || modeAxes === "y") && g.box.height >= 12;
          const x0 = hasX ? plot.posToVal(g.box.left, "x") : null;
          const x1 = hasX ? plot.posToVal(g.box.left + g.box.width, "x") : null;
          const y0 = hasY ? plot.posToVal(g.box.top + g.box.height, "y") : null;
          const y1 = hasY ? plot.posToVal(g.box.top, "y") : null;
          if (x0 !== null && x1 !== null && x1 > x0) {
            const nextY: AxisRange | null | "keep" =
              y0 !== null && y1 !== null && y1 > y0
                ? [y0, y1]
                : modeAxes === "xy"
                  ? "keep"
                  : zoomedYRef.current !== null
                    ? "keep"
                    : null;
            applyZoomScales([x0, x1], nextY);
            return;
          }
          if (y0 !== null && y1 !== null && y1 > y0) {
            applyZoomScales("keep", [y0, y1]);
            return;
          }
        }

        if (!g.moved) {
          const now = Date.now();
          const tapDist = Math.hypot(g.startClientX - lastTapX, g.startClientY - lastTapY);
          if (now - lastTapTime < 300 && tapDist < 28) {
            lastTapTime = 0;
            resetZoom();
            return;
          }
          lastTapTime = now;
          lastTapX = g.startClientX;
          lastTapY = g.startClientY;
          const lx = Math.max(0, Math.min(g.rect.width, g.startClientX - g.rect.left));
          const ly = Math.max(0, Math.min(g.rect.height, g.startClientY - g.rect.top));
          plot.setCursor({ left: lx, top: ly }, true);
        }
        return;
      }
      if (e.touches.length === 0) {
        gesture = { kind: "none" };
        setTouchSelect(null);
      }
    };

    over.addEventListener("wheel", onWheel, { passive: false });
    over.addEventListener("mousedown", onMouseDownCapture, true);
    over.addEventListener("touchstart", onTouchStart, { passive: false });
    over.addEventListener("touchmove", onTouchMove, { passive: false });
    over.addEventListener("touchend", onTouchEnd, { passive: false });
    over.addEventListener("touchcancel", onTouchEnd, { passive: false });

    return () => {
      activePanCleanup?.();
      over.removeEventListener("wheel", onWheel);
      over.removeEventListener("mousedown", onMouseDownCapture, true);
      over.removeEventListener("touchstart", onTouchStart);
      over.removeEventListener("touchmove", onTouchMove);
      over.removeEventListener("touchend", onTouchEnd);
      over.removeEventListener("touchcancel", onTouchEnd);
      plot.destroy();
      plotRef.current = null;
    };
  }, [
    seriesStructureKey,
    isCompact,
    panel.yMin,
    panel.yMax,
    xDomainKey,
    yLimitsKey,
    effectiveXMode,
    effectiveXMetric,
    effectiveLogX,
    effectiveLogY,
    effectiveUnit,
    showZeroLine,
    resolvedTheme,
    pctFraction,
  ]);

  // Update uPlot's mouse drag config in place when toggling maximize, zoom state, mode, or X/Y/XY axes
  useEffect(() => {
    const plot = plotRef.current;
    if (!plot || !plot.cursor.drag) return;
    const wantMouseBoxZoom =
      !isCoarsePointer &&
      (isMaximized
        ? interactionMode === "zoom" || (interactionMode === "pan" && !isZoomed)
        : !isZoomed || inlineDragMode === "zoom");
    plot.cursor.drag.x = wantMouseBoxZoom && (!isMaximized || zoomAxes !== "y");
    plot.cursor.drag.y = wantMouseBoxZoom && isMaximized && (zoomAxes === "xy" || zoomAxes === "y");
    plot.cursor.drag.dist = 8;
    plot.cursor.drag.setScale = false;
  }, [isMaximized, interactionMode, inlineDragMode, isZoomed, zoomAxes, seriesStructureKey]);

  // In-place live data update: swaps data without tearing down uPlot, preserving X & Y zoom and cursor!
  useEffect(() => {
    const plot = plotRef.current;
    if (!plot || !aligned.data || !aligned.expanded.length) return;
    if (plot.series.length !== aligned.data.length) return;

    const savedZoomX = zoomedXRef.current;
    const savedZoomY = zoomedYRef.current;
    const savedX = lastCursorXRef.current;
    const savedTop = lastCursorTopRef.current;

    const validX =
      savedZoomX &&
      savedZoomX[1] > savedZoomX[0] &&
      (!effectiveLogX || savedZoomX[0] > 0)
        ? savedZoomX
        : null;
    const validY =
      savedZoomY &&
      savedZoomY[1] > savedZoomY[0] &&
      (!effectiveLogY || savedZoomY[0] > 0)
        ? savedZoomY
        : null;

    isUpdatingDataRef.current = true;
    try {
      if (validX || validY) {
        plot.batch(() => {
          isExplicitScaleRef.current = false;
          plot.setData(aligned.data!, true);
          if (validX) {
            isExplicitScaleRef.current = true;
            plot.setScale("x", { min: validX[0], max: validX[1] });
          }
          if (validY) {
            plot.setScale("y", { min: validY[0], max: validY[1] });
          }
        });
      } else {
        isExplicitScaleRef.current = false;
        plot.setData(aligned.data, true);
      }
      if (savedX !== null) {
        restoreCursorAtSavedX(plot, savedX, savedTop);
      }
    } finally {
      isExplicitScaleRef.current = false;
      isUpdatingDataRef.current = false;
    }
  }, [aligned, alertMarkers, effectiveLogX, effectiveLogY]);

  // In-place resize: preserves zoom & exact data X cursor across maximize toggles, sidebar drags, and rotations
  useEffect(() => {
    const plot = plotRef.current;
    if (!plot) return;
    const nextW = Math.max(200, width);
    const nextH = effectiveHeight;
    if (plot.width === nextW && plot.height === nextH) return;
    const savedX = lastCursorXRef.current;
    const savedTop = lastCursorTopRef.current;
    isUpdatingDataRef.current = true;
    try {
      plot.setSize({ width: nextW, height: nextH });
      syncPlotBbox(plot);
      if (savedX !== null) {
        restoreCursorAtSavedX(plot, savedX, savedTop);
      }
    } finally {
      isUpdatingDataRef.current = false;
    }
  }, [width, effectiveHeight]);

  // Live hover-highlight of a curve when hovering its legend pill (instant redraw, preserves zoom!)
  useEffect(() => {
    const plot = plotRef.current;
    if (!plot) return;
    const cs = getComputedStyle(document.documentElement);
    const mutedColor = cs.getPropertyValue("--muted").trim() || "#8b949e";
    const metas = expandedMetaRef.current;
    for (let i = 0; i < metas.length; i++) {
      const m = metas[i];
      const uSer = plot.series[i + 1];
      if (!uSer) continue;
      const baseId = m.ghost ? m.id.replace(/::ghost$/, "") : m.id;
      const isMatch = highlightedId !== null && baseId === highlightedId;
      const isOtherDimmed = highlightedId !== null && !isMatch;
      const color = m.dimmed
        ? isMatch
          ? hexWithAlpha(mutedColor, "cc")
          : hexWithAlpha(mutedColor, isOtherDimmed ? "24" : "66")
        : m.ghost
          ? hexWithAlpha(m.color, isOtherDimmed ? "14" : "36")
          : isOtherDimmed
            ? hexWithAlpha(m.color, "2e")
            : m.color;
      const strokeW = m.ghost ? 1 : m.dimmed ? (isMatch ? 2.2 : 1.3) : isMatch ? 3.2 : 2.1;
      uSer.stroke = () => color;
      uSer.width = strokeW;
    }
    plot.redraw(false);
  }, [highlightedId, seriesStructureKey]);

  const clearPinnedCursor = () => {
    lastCursorXRef.current = null;
    setHover(null);
    plotRef.current?.setCursor({ left: -10, top: -10 }, true);
  };

  const xAxisTitle =
    effectiveXMode === "tokens"
      ? "Tokens"
      : effectiveXMode === "wall"
        ? "Elapsed Hours"
        : effectiveXMode === "metric" && effectiveXMetric
          ? effectiveXMetric
          : "Step";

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
    ctx.fillText(
      `${panel.title} (${xAxisTitle} ${effectiveLogX ? "Log" : "Lin"} / Y ${effectiveLogY ? "Log" : "Lin"})`,
      pad,
      24 * devicePixelRatio
    );
    ctx.drawImage(srcCanvas, pad, headerH);
    out.toBlob((blob) => {
      if (blob) downloadBlob(`${panel.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.png`, blob);
    });
  };

  const exportSvg = () => {
    const svg = buildPublicationSvg({
      title: panel.title,
      subtitle: panel.subtitle || `${xAxisTitle} (${effectiveLogX ? "log" : "linear"})`,
      xLabel: `${xAxisTitle}${effectiveLogX ? " (log scale)" : ""}`,
      yLabel: panel.kind === "delta" ? `Δ ${panel.metrics[0] || ""}` : panel.metrics.join(", ") || panel.expression || "",
      xMode: effectiveXMode,
      xMetric: effectiveXMetric,
      logX: effectiveLogX,
      logY: effectiveLogY,
      unit: effectiveUnit,
      zeroLine: showZeroLine,
      // The SVG is always drawn on white: use the light-surface palette steps whatever the UI theme.
      series: computedSeries
        .filter((s) => !mutedSeries[s.id] && !s.dimmed)
        .map((s) => ({ label: s.label, color: toLightSeriesColor(s.color), pts: s.pts, dash: s.dash })),
    });
    downloadBlob(
      `${panel.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.svg`,
      new Blob([svg], { type: "image/svg+xml;charset=utf-8" })
    );
  };

  const applyPatch = (patch: Partial<PanelConfig>) => {
    if (onPatch) onPatch(patch);
    else if (onUpdate) onUpdate({ ...panel, ...patch });
  };

  const togglePanelLogX = () => applyPatch({ xScaleOverride: effectiveLogX ? "linear" : "log" });
  const togglePanelLogY = () => {
    if (panel.kind === "delta") return;
    applyPatch({ yScale: effectiveLogY ? "linear" : "log" });
  };

  const handleQuickXAxisChange = (val: string) => {
    if (val === "__inherit__") {
      applyPatch({ xModeOverride: "inherit", xMetricOverride: null });
    } else if (val === "__step__" || val === "__tokens__" || val === "__wall__") {
      applyPatch({ xModeOverride: val.slice(2, -2) as XMode, xMetricOverride: null });
    } else {
      applyPatch({ xModeOverride: "metric", xMetricOverride: val });
    }
  };

  const currentXSelectVal =
    !panel.xModeOverride || panel.xModeOverride === "inherit"
      ? "__inherit__"
      : panel.xModeOverride === "metric"
        ? panel.xMetricOverride || "__inherit__"
        : `__${panel.xModeOverride}__`;

  const canCustomize = !readOnly && Boolean(onPatch || onUpdate);
  const axesOverridden = xScaleDiffersFromGlobal || yScaleDiffersFromGlobal || xAxisDiffersFromGlobal;

  const toggleMute = (id: string, solo: boolean) => {
    if (solo && computedSeries.length > 1) {
      const currentlySolo = computedSeries.every((s) => (s.id === id ? !mutedSeries[s.id] : Boolean(mutedSeries[s.id])));
      if (currentlySolo) {
        setMutedSeries({});
      } else {
        const next: Record<string, boolean> = {};
        for (const s of computedSeries) next[s.id] = s.id !== id;
        setMutedSeries(next);
      }
      return;
    }
    setMutedSeries((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const anyMuted = computedSeries.some((s) => mutedSeries[s.id]);
  const visiblePrimarySeries = computedSeries.filter((s) => !mutedSeries[s.id]);

  const scrubberSeries = useMemo(() => {
    const active = visiblePrimarySeries.filter((s) => !s.dimmed);
    const list = active.length > 0 ? active : visiblePrimarySeries;
    return list.map((s) => ({
      id: s.id,
      color: s.dimmed ? "var(--muted)" : s.color,
      pts: aligned.filteredPtsById.get(s.id) ?? [],
    }));
  }, [visiblePrimarySeries, aligned.filteredPtsById]);

  const scrubberFullX = useMemo(
    () => getDefaultXBounds(aligned.fullXRange, effectiveLogX),
    [aligned.fullXRange, effectiveLogX]
  );

  const scrubberFullY = useMemo(
    () =>
      aligned.fullYRange
        ? getDefaultYBounds(
            aligned.fullYRange[0],
            aligned.fullYRange[1],
            effectiveLogY,
            panel.yMin,
            panel.yMax
          )
        : null,
    [aligned.fullYRange, effectiveLogY, panel.yMin, panel.yMax]
  );

  const canGrabPlot =
    isZoomed &&
    (isMaximized ? interactionMode === "pan" : !isCoarsePointer && inlineDragMode === "pan");

  const formatSample = (sample: SampledPoint | null | undefined, fallback: number | null): string => {
    if (hover) {
      if (!sample) return "—";
      return `${sample.exact ? "" : "~"}${fmtValue(sample.y, effectiveUnit, false)}`;
    }
    return fmtValue(fallback, effectiveUnit, false);
  };

  // Floating tooltip horizontal position relative to .uplot-wrap
  const tooltipLeft =
    hover && hover.isPointerInside
      ? hover.bboxLeft + hover.cursorLeft + 250 > width
        ? Math.max(8, hover.bboxLeft + hover.cursorLeft - 235)
        : hover.bboxLeft + hover.cursorLeft + 14
      : 0;

  return (
    <div class={`panel-slot col-${panel.colSpan}`}>
      {isMaximized && (
        <div
          class="panel-max-backdrop"
          aria-hidden="true"
          onClick={() => setIsMaximized(false)}
        />
      )}
      <div
        ref={panelElRef}
        class={`panel ${isMaximized ? "maximized" : ""} ${isPortraitMax && !portraitTall ? "portrait-clamped" : ""} ${activeGutter ? `gutter-drag-${activeGutter}` : ""}`}
        role={isMaximized ? "dialog" : undefined}
        aria-modal={isMaximized ? true : undefined}
        aria-label={isMaximized ? `${panel.title} — maximized chart` : undefined}
      >
      {/* Row 1: Title + Structural Actions */}
      <div class="panel-head">
        <div class="panel-title-wrap">
          <div class="panel-title">
            <span>{panel.title}</span>
            {panel.kind === "delta" && baselineLabel && (
              <span class="badge pin">vs {baselineLabel}</span>
            )}
            {panel.kind === "expression" && panel.expression && (
              <span class="badge">fx: {panel.expression}</span>
            )}
          </div>
          {panel.subtitle && <div class="panel-sub">{panel.subtitle}</div>}
        </div>

        {/* Minimal header: every option lives in a menu named after its contents. */}
        <div class="panel-tools">
          {isZoomed && !isMaximized && (
            <>
              {!isCoarsePointer && (
                <div class="pill-group inline-drag-toggle" role="group" aria-label="Drag mode while zoomed">
                  <button
                    type="button"
                    class={`btn xs ${inlineDragMode === "pan" ? "active" : ""}`}
                    aria-pressed={inlineDragMode === "pan"}
                    title="Drag to move around zoomed plot (Shift+drag to box-zoom)"
                    onClick={() => setInlineDragMode("pan")}
                  >
                    Pan
                  </button>
                  <button
                    type="button"
                    class={`btn xs ${inlineDragMode === "zoom" ? "active" : ""}`}
                    aria-pressed={inlineDragMode === "zoom"}
                    title="Drag to box-zoom deeper (Shift+drag to pan)"
                    onClick={() => setInlineDragMode("zoom")}
                  >
                    Box
                  </button>
                </div>
              )}
              {isYZoomed && (
                <button
                  type="button"
                  class="btn menu-trigger"
                  onClick={fitY}
                  title="Auto-fit Y axis to visible X range"
                >
                  Fit Y
                </button>
              )}
              <button
                type="button"
                class="btn menu-trigger primary"
                onClick={resetZoom}
                title="Reset zoom (or double-click chart)"
              >
                Reset zoom
              </button>
            </>
          )}

          {canCustomize && (
            <Menu
              label="Axes"
              icon="axes"
              title="Axes: X source, linear/log scales, axis limits"
              indicator={axesOverridden}
              width={268}
            >
              {(close) => (
                <>
                  <MenuLabel>X axis</MenuLabel>
                  <select
                    class="select full"
                    aria-label="X-axis source for this panel"
                    value={currentXSelectVal}
                    onChange={(e) => handleQuickXAxisChange((e.target as HTMLSelectElement).value)}
                  >
                    <option value="__inherit__">
                      Chart default ({view.xMode === "metric" && view.xMetric ? view.xMetric : X_MODE_LABEL[view.xMode]})
                    </option>
                    <option value="__step__">Step</option>
                    <option value="__tokens__">Tokens</option>
                    <option value="__wall__">Wall-clock hours</option>
                    {availableMetrics.length > 0 && (
                      <optgroup label="Another metric">
                        {availableMetrics.map((m) => (
                          <option key={m} value={m}>{m}</option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                  <MenuSegment
                    label="X scale"
                    value={effectiveLogX}
                    options={[
                      { value: false, label: "Linear" },
                      { value: true, label: "Log" },
                    ]}
                    onChange={togglePanelLogX}
                  />
                  <MenuSegment
                    label="Y scale"
                    value={effectiveLogY}
                    disabled={panel.kind === "delta"}
                    title={panel.kind === "delta" ? "Delta panels contain negative values and always use a linear Y axis" : undefined}
                    options={[
                      { value: false, label: "Linear" },
                      { value: true, label: "Log" },
                    ]}
                    onChange={togglePanelLogY}
                  />
                  <MenuSep />
                  {axesOverridden && (
                    <MenuItem
                      onClick={() =>
                        applyPatch({
                          xModeOverride: "inherit",
                          xMetricOverride: null,
                          xScaleOverride: "inherit",
                          yScale: "inherit",
                        })
                      }
                    >
                      Use chart defaults
                    </MenuItem>
                  )}
                  {onEdit && (
                    <MenuItem
                      onClick={() => {
                        close();
                        onEdit(panel);
                      }}
                    >
                      Axis limits & metrics…
                    </MenuItem>
                  )}
                </>
              )}
            </Menu>
          )}

          {canCustomize && (
            <Menu
              label={`Smooth ${effectiveSmooth.toFixed(2)}`}
              title="EMA smoothing for this panel"
              indicator={isSmoothOverridden}
              width={240}
            >
              {() => (
                <>
                  <MenuLabel>EMA smoothing</MenuLabel>
                  <div class="menu-slider">
                    <input
                      type="range"
                      min="0"
                      max="0.95"
                      step="0.05"
                      aria-label="EMA smoothing for this panel"
                      value={effectiveSmooth}
                      onInput={(e) => applyPatch({ smoothOverride: parseFloat((e.target as HTMLInputElement).value) })}
                    />
                    <span class="menu-slider-value">{effectiveSmooth.toFixed(2)}</span>
                  </div>
                  <div class="menu-note">
                    {isSmoothOverridden
                      ? `Overrides the chart default (${view.smoothAlpha.toFixed(2)}).`
                      : "Following the chart default."}
                  </div>
                  {isSmoothOverridden && (
                    <>
                      <MenuSep />
                      <MenuItem onClick={() => applyPatch({ smoothOverride: null })}>Use chart default</MenuItem>
                    </>
                  )}
                </>
              )}
            </Menu>
          )}

          <Menu label="Export" icon="download" title="Export: PNG image or SVG vector" width={200}>
            {(close) => (
              <>
                <MenuItem
                  hint=".png"
                  onClick={() => {
                    close();
                    exportPng();
                  }}
                >
                  Image
                </MenuItem>
                <MenuItem
                  hint=".svg"
                  onClick={() => {
                    close();
                    exportSvg();
                  }}
                >
                  Vector (publication)
                </MenuItem>
              </>
            )}
          </Menu>

          {!isMaximized && !readOnly && (onEdit || onPatch || onUpdate || onMove || onDuplicate || onDelete) && (
            <Menu label="Panel" icon="panel" title="Panel: edit, width, reorder, duplicate, remove" width={236}>
              {(close) => (
                <>
                  {onEdit && (
                    <MenuItem
                      onClick={() => {
                        close();
                        onEdit(panel);
                      }}
                    >
                      Edit metrics & style…
                    </MenuItem>
                  )}
                  {(onPatch || onUpdate) && (
                    <MenuSegment
                      label="Width"
                      value={panel.colSpan}
                      options={[
                        { value: 12, label: "Full" },
                        { value: 6, label: "½" },
                        { value: 4, label: "⅓" },
                      ]}
                      onChange={(colSpan) => applyPatch({ colSpan })}
                    />
                  )}
                  {onMove && (
                    <>
                      <MenuSep />
                      <MenuItem onClick={() => onMove(panel.id, -1)}>Move earlier</MenuItem>
                      <MenuItem onClick={() => onMove(panel.id, 1)}>Move later</MenuItem>
                    </>
                  )}
                  {onDuplicate && (
                    <MenuItem
                      onClick={() => {
                        close();
                        onDuplicate(panel);
                      }}
                    >
                      Duplicate
                    </MenuItem>
                  )}
                  {onDelete && (
                    <>
                      <MenuSep />
                      <MenuItem
                        danger
                        onClick={() => {
                          close();
                          onDelete(panel.id);
                        }}
                      >
                        Remove panel
                      </MenuItem>
                    </>
                  )}
                </>
              )}
            </Menu>
          )}

          {!isMaximized ? (
            <button
              type="button"
              class="btn menu-trigger panel-expand-btn"
              title="Maximize plot with dynamic zoom & pan"
              aria-label="Maximize plot"
              onClick={() => setIsMaximized(true)}
            >
              <Icon name="maximize" size={13} />
            </button>
          ) : (
            <button
              type="button"
              class="btn menu-trigger panel-close-btn"
              title="Exit maximized plot (Esc)"
              aria-label="Exit maximized plot"
              onClick={() => setIsMaximized(false)}
            >
              <Icon name="close" size={14} />
              <span>Close</span>
            </button>
          )}
        </div>
      </div>

      {/* Interactive dynamic zoom & pan toolbar (shown while maximized) */}
      {isMaximized && (
        <div class="max-zoom-bar">
          <div class="max-zoom-controls">
            <div class="pill-group" role="group" aria-label="Pointer interaction mode">
              <button
                type="button"
                class={`btn xs ${interactionMode === "pan" ? "active" : ""}`}
                aria-pressed={interactionMode === "pan"}
                title={
                  isCoarsePointer
                    ? "Drag to pan when zoomed · Tap to pin cursor · 2-finger pinch zooms"
                    : "Drag to pan when zoomed (Shift+drag to box-zoom) · Hover inspects"
                }
                onClick={() => setInteractionMode("pan")}
              >
                <Icon name="move" size={12} />
                <span>Pan</span>
              </button>
              <button
                type="button"
                class={`btn xs ${interactionMode === "inspect" ? "active" : ""}`}
                aria-pressed={interactionMode === "inspect"}
                title="Scrub comparison crosshair without panning or box-zooming (2-finger pinch still zooms)"
                onClick={() => setInteractionMode("inspect")}
              >
                <Icon name="crosshair" size={12} />
                <span>Inspect</span>
              </button>
              <button
                type="button"
                class={`btn xs ${interactionMode === "zoom" ? "active" : ""}`}
                aria-pressed={interactionMode === "zoom"}
                title="Drag to box-zoom into a selected region (Shift+drag to pan)"
                onClick={() => setInteractionMode("zoom")}
              >
                <Icon name="selectBox" size={12} />
                <span>Box</span>
              </button>
            </div>

            <div class="pill-group" role="group" aria-label="Zoom axes">
              <button
                type="button"
                class={`btn xs ${zoomAxes === "x" ? "active" : ""}`}
                aria-pressed={zoomAxes === "x"}
                title="Zoom X axis and auto-fit Y to visible data"
                onClick={() => setZoomAxes("x")}
              >
                X
              </button>
              <button
                type="button"
                class={`btn xs ${zoomAxes === "y" ? "active" : ""}`}
                aria-pressed={zoomAxes === "y"}
                title="Rescale Y axis independently without changing X"
                onClick={() => setZoomAxes("y")}
              >
                Y
              </button>
              <button
                type="button"
                class={`btn xs ${zoomAxes === "xy" ? "active" : ""}`}
                aria-pressed={zoomAxes === "xy"}
                title={
                  isCoarsePointer
                    ? "Independent 2D zoom — pinch horizontally for X, vertically for Y, diagonally for both"
                    : "Zoom both X and Y axes freely in 2D"
                }
                onClick={() => setZoomAxes("xy")}
              >
                XY
              </button>
            </div>

            <div class="max-zoom-step-btns">
              <button
                type="button"
                class="btn xs"
                title="Zoom out (-)"
                aria-label="Zoom out"
                onClick={() => stepZoom("out")}
              >
                <Icon name="zoomOut" size={13} />
              </button>
              <button
                type="button"
                class="btn xs"
                title="Zoom in (+)"
                aria-label="Zoom in"
                onClick={() => stepZoom("in")}
              >
                <Icon name="zoomIn" size={13} />
              </button>
              {isYZoomed && (
                <button
                  type="button"
                  class="btn xs"
                  title="Auto-fit Y axis to the visible X window (or double-click Y axis)"
                  onClick={fitY}
                >
                  Fit Y
                </button>
              )}
              <button
                type="button"
                class={`btn xs ${isZoomed ? "primary" : ""}`}
                disabled={!isZoomed}
                title="Reset zoom (0, R, or double-click / double-tap)"
                onClick={resetZoom}
              >
                Reset
              </button>
            </div>

            {isPortraitMax && (
              <div class="pill-group" role="group" aria-label="Portrait plot aspect ratio">
                <button
                  type="button"
                  class={`btn xs ${!portraitTall ? "active" : ""}`}
                  aria-pressed={!portraitTall}
                  title="Balanced aspect ratio for portrait screens"
                  onClick={() => setPortraitTall(false)}
                >
                  Fit
                </button>
                <button
                  type="button"
                  class={`btn xs ${portraitTall ? "active" : ""}`}
                  aria-pressed={portraitTall}
                  title="Stretch plot to full screen height"
                  onClick={() => setPortraitTall(true)}
                >
                  Tall
                </button>
              </div>
            )}
          </div>

          <span class="max-zoom-hint">
            {isCoarsePointer
              ? "Drag to pan · Pinch to zoom · Drag X/Y axis ticks to rescale · Double-tap to reset"
              : "Scroll to zoom · Drag or arrows to pan · Drag X/Y axis ticks to rescale · Double-click to reset"}
          </span>
        </div>
      )}

      {/* Row 3: Clear Top-Docked Legend (Exact Crosshair Values When Hovering Any Synced Chart, Latest When Idle) */}
      {computedSeries.length > 0 && (
        <div class="legend-bar">
          <div class="legend-top">
            {!showStatsTable ? (
              <div class="legend-pills">
                {computedSeries.map((s) => {
                  const isMuted = Boolean(mutedSeries[s.id]);
                  const isHi = highlightedId === s.id;
                  const sample = hover ? hover.samples[s.id] : undefined;
                  const swatchColor = s.dimmed ? "var(--muted)" : s.color;
                  return (
                    <div
                      key={s.id}
                      class={`legend-pill ${isMuted ? "muted" : ""} ${s.dimmed ? "deselected" : ""} ${isHi ? "highlighted" : ""}`}
                      title={
                        s.dimmed
                          ? "Deselected run (greyed out) · Click to hide/show · Re-check in Runs sidebar to restore"
                          : "Hover to highlight curve · Click to hide/show · Shift+Click or Double-Click to solo"
                      }
                      onMouseEnter={() => !isMuted && setHighlightedId(s.id)}
                      onMouseLeave={() => setHighlightedId((cur) => (cur === s.id ? null : cur))}
                      onClick={(e) => toggleMute(s.id, e.shiftKey)}
                      onDblClick={() => toggleMute(s.id, true)}
                    >
                      <LineSwatch color={swatchColor} dash={s.dimmed ? (s.dash ?? [4, 4]) : s.dash} />
                      <span class="legend-name">{s.label}</span>
                      {s.subLabel && <span class="legend-metric-tag">({s.subLabel})</span>}
                      <span class="legend-val">
                        {isMuted ? "hidden" : formatSample(sample, s.lastY)}
                      </span>
                    </div>
                  );
                })}
              </div>
            ) : (
              <span class="panel-sub">Click row to toggle · Double-click to solo · Hover to isolate curve</span>
            )}

            <div class="legend-meta-actions">
              {hover && (
                <span class="legend-x-readout">
                  <span>{xAxisTitle}: {fmtXExact(hover.xVal, effectiveXMode, effectiveXMetric)}</span>
                  <button
                    type="button"
                    class="legend-x-clear"
                    title="Clear comparison cursor"
                    aria-label="Clear comparison cursor"
                    onClick={clearPinnedCursor}
                  >
                    ×
                  </button>
                </span>
              )}
              {anyMuted && (
                <button class="btn xs" onClick={() => setMutedSeries({})} title="Show all hidden curves">
                  Show All
                </button>
              )}
              <button
                class={`btn xs ${showStatsTable ? "active" : ""}`}
                title="Toggle detailed legend table (Value / Min / Max)"
                onClick={() => setShowStatsTable(!showStatsTable)}
              >
                {showStatsTable ? "Pills" : "Stats"}
              </button>
            </div>
          </div>

          {showStatsTable && (
            <div class="legend-table-wrap">
              <table class="legend-table">
                <thead>
                  <tr>
                    <th>Curve</th>
                    <th class="num">{hover ? `@ ${fmtXExact(hover.xVal, effectiveXMode, effectiveXMetric)}` : "Latest"}</th>
                    <th class="num">Min</th>
                    <th class="num">Max</th>
                    <th class="num">Pts</th>
                  </tr>
                </thead>
                <tbody>
                  {computedSeries.map((s) => {
                    const isMuted = Boolean(mutedSeries[s.id]);
                    const sample = hover ? hover.samples[s.id] : undefined;
                    return (
                      <tr
                        key={s.id}
                        class={`${isMuted ? "muted" : ""} ${s.dimmed ? "deselected" : ""}`}
                        onMouseEnter={() => !isMuted && setHighlightedId(s.id)}
                        onMouseLeave={() => setHighlightedId((cur) => (cur === s.id ? null : cur))}
                        onClick={(e) => toggleMute(s.id, e.shiftKey)}
                        onDblClick={() => toggleMute(s.id, true)}
                      >
                        <td>
                          <span style={{ display: "inline-flex", alignItems: "center", gap: "7px" }}>
                            <LineSwatch color={s.dimmed ? "var(--muted)" : s.color} dash={s.dimmed ? (s.dash ?? [4, 4]) : s.dash} />
                            <b>{s.label}</b>
                            {s.subLabel && <span class="legend-metric-tag">({s.subLabel})</span>}
                          </span>
                        </td>
                        <td class="num"><b>{isMuted ? "—" : formatSample(sample, s.lastY)}</b></td>
                        <td class="num">{fmtValue(s.minY, effectiveUnit, false)}</td>
                        <td class="num">{fmtValue(s.maxY, effectiveUnit, false)}</td>
                        <td class="num">{s.pts.length.toLocaleString()}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Plot Stage: Canvas + Direct Axis-Gutter Rescale Zones + Exact Dots + Tooltip + Maximized X Scrubber */}
      <div ref={stageRef} class="panel-max-stage">
      {!aligned.data ? (
        <div class="chart-empty" style={{ height: `${effectiveHeight}px` }}>
          {runs.length === 0
            ? "No runs selected — check runs in the sidebar to plot"
            : panel.kind === "delta" && runs.length < 2
              ? "Pin a baseline and include at least 2 runs to plot Matched-X Δ"
              : effectiveLogY || effectiveLogX
                ? "No strictly positive (> 0) data points for Log scale — switch X or Y to Lin above"
                : "No matching data points for current axis/filter"}
        </div>
      ) : (
        <>
        <div
          ref={wrapRef}
          class={`uplot-wrap ${canGrabPlot ? "can-pan" : ""} ${isMaximized ? `mode-${interactionMode}` : ""} ${isPanning ? "panning" : ""}`}
          onMouseEnter={() => {
            pointerInsideRef.current = true;
          }}
          onMouseLeave={() => {
            pointerInsideRef.current = false;
            lastCursorXRef.current = null;
            setHover(null);
          }}
        >
          <div ref={hostRef} />

          {/* Direct draggable/scrollable Y-axis and X-axis rescale gutters */}
          {plotBbox && plotBbox.width > 0 && plotBbox.height > 0 && (
            <>
              <div
                ref={gutterYRef}
                class={`axis-gutter axis-gutter-y ${activeGutter === "y" ? "active" : ""}`}
                title="Drag up/down or scroll to rescale Y axis · Double-click to fit Y"
                aria-label="Rescale Y axis"
                style={{
                  left: "0px",
                  top: `${plotBbox.top}px`,
                  width: `${Math.max(36, plotBbox.left)}px`,
                  height: `${plotBbox.height}px`,
                }}
                onPointerDown={(e) => handleGutterPointerDown("y", e)}
              />
              <div
                ref={gutterXRef}
                class={`axis-gutter axis-gutter-x ${activeGutter === "x" ? "active" : ""}`}
                title="Drag left/right or scroll to rescale X axis · Double-click to reset X"
                aria-label="Rescale X axis"
                style={{
                  left: `${plotBbox.left}px`,
                  top: `${plotBbox.top + plotBbox.height}px`,
                  width: `${plotBbox.width}px`,
                  height: `${Math.max(26, plotBbox.totalH - (plotBbox.top + plotBbox.height))}px`,
                }}
                onPointerDown={(e) => handleGutterPointerDown("x", e)}
              />
            </>
          )}

          {/* Touch drag-zoom selection overlay (used in maximized Box mode on touch screens) */}
          {touchSelect && (
            <div
              class="chart-touch-select"
              style={{
                left: `${touchSelect.left}px`,
                top: `${touchSelect.top}px`,
                width: `${touchSelect.width}px`,
                height: `${touchSelect.height}px`,
              }}
            />
          )}

          {/* Exact intersection dots right on the vertical crosshair line (across ALL synced panels!) */}
          {hover &&
            visiblePrimarySeries.map((s) => {
              const sample = hover.samples[s.id];
              if (!sample || sample.py < 0 || sample.py > hover.bboxHeight) return null;
              return (
                <div
                  key={`dot-${s.id}`}
                  class={`chart-intersect-dot ${s.dimmed ? "deselected" : ""}`}
                  style={{
                    left: `${hover.bboxLeft + hover.cursorLeft}px`,
                    top: `${hover.bboxTop + sample.py}px`,
                    background: s.dimmed ? "var(--muted)" : s.color,
                  }}
                />
              );
            })}

          {/* Floating Crosshair Tooltip on desktop/tablet (narrow phones use live top legend pills so curves stay clear) */}
          {!isCompact && hover && hover.isPointerInside && visiblePrimarySeries.length > 0 && (
            <div class="chart-tooltip" style={{ left: `${tooltipLeft}px` }}>
              <div class="chart-tooltip-head">
                <span>{xAxisTitle}: {fmtXExact(hover.xVal, effectiveXMode, effectiveXMetric)}</span>
                {effectiveSmooth > 0 && <span>EMA {effectiveSmooth.toFixed(2)}</span>}
              </div>
              {visiblePrimarySeries.map((s) => {
                const sample = hover.samples[s.id];
                const rawSample = hover.rawSamples[s.id];
                return (
                  <div key={s.id} class={`chart-tooltip-row ${s.dimmed ? "deselected" : ""}`}>
                    <span class="chart-tooltip-label">
                      <LineSwatch color={s.dimmed ? "var(--muted)" : s.color} dash={s.dimmed ? (s.dash ?? [4, 4]) : s.dash} width={16} />
                      <span>{s.label}</span>
                    </span>
                    <span class="chart-tooltip-val">
                      {sample ? `${sample.exact ? "" : "~"}${fmtValue(sample.y, effectiveUnit, false)}` : "—"}
                      {effectiveSmooth > 0 && !s.dimmed && rawSample && (
                        <span class="chart-tooltip-raw">(raw {fmtValue(rawSample.y, effectiveUnit, false)})</span>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Interactive X-axis overview scrubber (aligned with plot X range while maximized) */}
        {isMaximized && scrubberFullX && (
          <RangeScrubber
            series={scrubberSeries}
            fullXBounds={scrubberFullX}
            fullYBounds={scrubberFullY}
            currentX={zoomXSnapshot}
            isLogX={effectiveLogX}
            isLogY={effectiveLogY}
            xMode={effectiveXMode}
            xMetric={effectiveXMetric}
            padLeft={plotBbox ? Math.round(plotBbox.left) : 0}
            padRight={plotBbox ? Math.max(0, Math.round(plotBbox.totalW - (plotBbox.left + plotBbox.width))) : 0}
            onChange={(nextX) => applyZoomScales(nextX, zoomedYRef.current !== null ? "keep" : null)}
            onReset={() => applyZoomScales(null, "keep")}
          />
        )}
        </>
      )}
      </div>
      </div>
    </div>
  );
}
