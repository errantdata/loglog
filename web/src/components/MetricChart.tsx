import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import { getRunColor, getRunDash, toLightSeriesColor } from "../lib/colors";
import { useResolvedTheme } from "../lib/useResolvedTheme";
import { Menu, MenuItem, MenuLabel, MenuSegment, MenuSep } from "./Menu";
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
import type { AlertItem, DashboardViewConfig, PanelConfig, RunMeta, ScalarTuple, XMode } from "../lib/types";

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
  const hostRef = useRef<HTMLDivElement>(null);
  const plotRef = useRef<uPlot | null>(null);
  const expandedMetaRef = useRef<ComputedSeries[]>([]);
  const pointerInsideRef = useRef(false);
  const alignedRef = useRef<{
    data: uPlot.AlignedData | null;
    expanded: ComputedSeries[];
    filteredPtsById: Map<string, XYPoint[]>;
    filteredRawById: Map<string, XYPoint[]>;
    fullXRange: [number, number] | null;
  }>({
    data: null,
    expanded: [],
    filteredPtsById: new Map(),
    filteredRawById: new Map(),
    fullXRange: null,
  });
  const alertMarkersRef = useRef<{ x: number; title: string; level: string; color: string }[]>([]);
  const effectiveLogXRef = useRef(false);
  const effectiveLogYRef = useRef(false);
  const effectiveSmoothRef = useRef(0);
  const zoomedXRef = useRef<[number, number] | null>(null);
  const lastCursorXRef = useRef<number | null>(null);
  const lastCursorTopRef = useRef<number>(20);
  const isUpdatingDataRef = useRef(false);
  const xDomainKeyRef = useRef("");

  const [width, setWidth] = useState(() =>
    typeof window !== "undefined" ? Math.max(220, Math.min(640, window.innerWidth - 40)) : 640
  );
  const [mutedSeries, setMutedSeries] = useState<Record<string, boolean>>({});
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [showStatsTable, setShowStatsTable] = useState(false);
  const [hover, setHover] = useState<HoverReadout | null>(null);
  const [isZoomed, setIsZoomed] = useState(false);
  const isCompact = width < 480;
  const effectiveHeight = isCompact ? Math.min(panel.height || 260, 230) : panel.height || 260;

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
            ...computeSeriesStats(smoothed),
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
            ...computeSeriesStats(smoothed),
          });
        }
      }
    }

    const markers: { x: number; title: string; level: string; color: string }[] = [];
    for (const r of runs) {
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
    resolvedTheme, // run colours are stepped per (resolved) theme
    runIndexMap,
  ]);

  // Percent axes: whether the data is a 0–1 fraction is a property of the data, not the ticks.
  const pctFraction = useMemo(() => isFractionData(computedSeries), [computedSeries]);

  // Align into uPlot columnar arrays AND keep log-filtered sorted XY arrays per series for exact cursor sampling
  const aligned = useMemo(() => {
    const includeGhost = effectiveSmooth > 0 && (panel.showRawGhost ?? view.showRawGhost);
    const expanded: ComputedSeries[] = [];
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
      if (includeGhost && validRaw.length > 1) {
        expanded.push({ ...s, id: `${s.id}::ghost`, pts: validRaw, ghost: true, label: `${s.label} (raw)` });
      }
      expanded.push({ ...s, pts: validPts });
    }

    const xSet = new Set<number>();
    const seriesMaps: Map<number, number>[] = [];

    for (const s of expanded) {
      const mp = new Map<number, number>();
      for (const p of s.pts) {
        xSet.add(p.x);
        mp.set(p.x, p.y);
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
        fullXRange: null as [number, number] | null,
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
      fullXRange: [xs[0], xs[xs.length - 1]] as [number, number],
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
      .map((s) => `${s.id}:${s.color}:${(s.dash || []).join(",")}:${s.ghost ? 1 : 0}`)
      .join("|");
  }, [aligned.data, aligned.expanded]);

  const xDomainKey = `${effectiveXMode}:${effectiveXMode === "metric" ? effectiveXMetric || "" : ""}`;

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

  // Build uPlot instance ONLY when structural options or series membership change
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;

    // Reset zoom & cursor only when the X-axis domain itself changes (e.g. Step -> Tokens).
    const domainChanged = xDomainKeyRef.current !== "" && xDomainKeyRef.current !== xDomainKey;
    xDomainKeyRef.current = xDomainKey;
    if (domainChanged) {
      zoomedXRef.current = null;
      lastCursorXRef.current = null;
      setIsZoomed(false);
      setHover(null);
    }

    const savedZoom = zoomedXRef.current;
    const savedX = lastCursorXRef.current;
    const savedTop = lastCursorTopRef.current;

    if (plotRef.current) {
      plotRef.current.destroy();
      plotRef.current = null;
    }

    const curAligned = alignedRef.current;
    if (!seriesStructureKey || !curAligned.data || !curAligned.expanded.length) {
      setIsZoomed(false);
      setHover(null);
      return;
    }

    const cs = getComputedStyle(document.documentElement);
    const mutedColor = cs.getPropertyValue("--muted").trim() || "#8b949e";
    const gridColor = cs.getPropertyValue("--grid-stroke").trim() || "rgba(48,54,61,0.65)";
    const borderColor = cs.getPropertyValue("--border").trim() || "#30363d";

    // Sync by EXACT DATA X-VALUE across all panels sharing the same X-axis domain!
    const syncGroup = getSyncGroup(`loglog-x:${xDomainKey}`);

    const uSeries: uPlot.Series[] = [
      {},
      ...curAligned.expanded.map((s) => ({
        label: s.label,
        stroke: s.ghost ? hexWithAlpha(s.color, "36") : s.color,
        width: s.ghost ? 1 : 2.1,
        dash: s.dash,
        spanGaps: true,
        show: true,
        points: {
          show: (u: uPlot) => !s.ghost && u.data[0].length <= 45,
          size: 5,
          fill: s.color,
        },
      })),
    ];

    const isCoarsePointer =
      typeof window !== "undefined" && Boolean(window.matchMedia?.("(pointer: coarse)").matches);
    const axisFont = isCompact
      ? "10px ui-monospace, SFMono-Regular, Menlo, monospace"
      : "11px ui-monospace, SFMono-Regular, Menlo, monospace";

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
        },
        // Disable horizontal drag-zoom on touch screens so vertical page scrolling stays effortless.
        drag: isCoarsePointer ? { x: false, y: false } : { x: true, y: false, uni: 50 },
      },
      legend: { show: false },
      scales: {
        x: {
          time: false,
          distr: effectiveLogX ? 3 : 1,
          range: (_u, dataMin, dataMax) => {
            if (!Number.isFinite(dataMin) || !Number.isFinite(dataMax)) return [1, 10];
            if (effectiveLogX) {
              const lo = Math.max(1e-9, dataMin);
              const hi = Math.max(lo * 1.1, dataMax * 1.03);
              return [lo, hi];
            }
            const span = dataMax - dataMin;
            return span > 0 ? [dataMin, dataMax + span * 0.02] : [dataMin - 1, dataMax + 1];
          },
        },
        y: {
          distr: effectiveLogY ? 3 : 1,
          range: (_u, dataMin, dataMax) => {
            let lo = panel.yMin !== undefined && panel.yMin !== null ? panel.yMin : dataMin;
            let hi = panel.yMax !== undefined && panel.yMax !== null ? panel.yMax : dataMax;
            if (!Number.isFinite(lo) || !Number.isFinite(hi)) return effectiveLogY ? [0.1, 10] : [0, 1];
            if (effectiveLogY) {
              lo = Math.max(1e-9, lo * 0.92);
              hi = Math.max(lo * 1.1, hi * 1.08);
              return [lo, hi];
            }
            const span = hi - lo;
            const pad = span > 0 ? span * 0.08 : Math.max(0.02, Math.abs(lo) * 0.1 || 0.5);
            if (panel.yMin === undefined || panel.yMin === null) lo -= pad;
            if (panel.yMax === undefined || panel.yMax === null) hi += pad;
            return [lo, hi];
          },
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
              const zoomed = curSpan < fullSpan * 0.96;
              zoomedXRef.current = zoomed ? [curMin, curMax] : null;
              setIsZoomed(zoomed);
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

    isUpdatingDataRef.current = true;
    const plot = new uPlot(opts, curAligned.data, el);
    plotRef.current = plot;
    try {
      if (savedZoom && (!effectiveLogX || (savedZoom[0] > 0 && savedZoom[1] > savedZoom[0]))) {
        plot.setScale("x", { min: savedZoom[0], max: savedZoom[1] });
        setIsZoomed(true);
      } else {
        zoomedXRef.current = null;
        setIsZoomed(false);
      }
      if (savedX !== null) {
        restoreCursorAtSavedX(plot, savedX, savedTop);
      }
    } finally {
      isUpdatingDataRef.current = false;
    }

    return () => {
      plot.destroy();
      plotRef.current = null;
    };
  }, [
    seriesStructureKey,
    isCompact,
    panel.yMin,
    panel.yMax,
    xDomainKey,
    effectiveXMode,
    effectiveXMetric,
    effectiveLogX,
    effectiveLogY,
    effectiveUnit,
    showZeroLine,
    resolvedTheme,
    pctFraction,
  ]);

  // In-place live data update: swaps data without tearing down uPlot, preserving zoom & X cursor!
  useEffect(() => {
    const plot = plotRef.current;
    if (!plot || !aligned.data || !aligned.expanded.length) return;
    if (plot.series.length !== aligned.data.length) return;

    const savedZoom = zoomedXRef.current;
    const savedX = lastCursorXRef.current;
    const savedTop = lastCursorTopRef.current;

    isUpdatingDataRef.current = true;
    try {
      if (savedZoom && (!effectiveLogX || (savedZoom[0] > 0 && savedZoom[1] > savedZoom[0]))) {
        plot.batch(() => {
          plot.setData(aligned.data!, true);
          plot.setScale("x", { min: savedZoom[0], max: savedZoom[1] });
        });
      } else {
        plot.setData(aligned.data, true);
      }
      if (savedX !== null) {
        restoreCursorAtSavedX(plot, savedX, savedTop);
      }
    } finally {
      isUpdatingDataRef.current = false;
    }
  }, [aligned, alertMarkers, effectiveLogX]);

  // In-place resize: preserves zoom & exact data X cursor across sidebar drags / rotations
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
    const metas = expandedMetaRef.current;
    for (let i = 0; i < metas.length; i++) {
      const m = metas[i];
      const uSer = plot.series[i + 1];
      if (!uSer) continue;
      const baseId = m.ghost ? m.id.replace(/::ghost$/, "") : m.id;
      const isMatch = highlightedId !== null && baseId === highlightedId;
      const isDimmed = highlightedId !== null && !isMatch;
      const color = m.ghost
        ? hexWithAlpha(m.color, isDimmed ? "14" : "36")
        : isDimmed
          ? hexWithAlpha(m.color, "2e")
          : m.color;
      const strokeW = m.ghost ? 1 : isMatch ? 3.2 : 2.1;
      uSer.stroke = () => color;
      uSer.width = strokeW;
    }
    plot.redraw(false);
  }, [highlightedId, seriesStructureKey]);

  const resetZoom = () => {
    const plot = plotRef.current;
    if (!plot || !aligned.fullXRange) return;
    const [fMin, fMax] = aligned.fullXRange;
    const lo = effectiveLogX ? Math.max(1e-9, fMin) : fMin;
    const hi = effectiveLogX ? Math.max(lo * 1.1, fMax * 1.03) : fMax + (fMax - fMin) * 0.02;
    zoomedXRef.current = null;
    plot.setScale("x", { min: lo, max: hi });
    setIsZoomed(false);
  };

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
        .filter((s) => !mutedSeries[s.id])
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
    <div class={`panel col-${panel.colSpan}`}>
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
          {isZoomed && (
            <button class="btn menu-trigger primary" onClick={resetZoom} title="Reset zoom (or double-click chart)">
              Reset zoom
            </button>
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

          {!readOnly && (onEdit || onPatch || onUpdate || onMove || onDuplicate || onDelete) && (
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
        </div>
      </div>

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
                  return (
                    <div
                      key={s.id}
                      class={`legend-pill ${isMuted ? "muted" : ""} ${isHi ? "highlighted" : ""}`}
                      title="Hover to highlight curve · Click to hide/show · Shift+Click or Double-Click to solo"
                      onMouseEnter={() => !isMuted && setHighlightedId(s.id)}
                      onMouseLeave={() => setHighlightedId((cur) => (cur === s.id ? null : cur))}
                      onClick={(e) => toggleMute(s.id, e.shiftKey)}
                      onDblClick={() => toggleMute(s.id, true)}
                    >
                      <LineSwatch color={s.color} dash={s.dash} />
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
                        class={isMuted ? "muted" : ""}
                        onMouseEnter={() => !isMuted && setHighlightedId(s.id)}
                        onMouseLeave={() => setHighlightedId((cur) => (cur === s.id ? null : cur))}
                        onClick={(e) => toggleMute(s.id, e.shiftKey)}
                        onDblClick={() => toggleMute(s.id, true)}
                      >
                        <td>
                          <span style={{ display: "inline-flex", alignItems: "center", gap: "7px" }}>
                            <LineSwatch color={s.color} dash={s.dash} />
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

      {/* Plot Canvas + Exact Vertical-Line Intersection Dots + Floating Crosshair Tooltip */}
      {!aligned.data ? (
        <div class="chart-empty" style={{ height: `${effectiveHeight}px` }}>
          {panel.kind === "delta" && runs.length < 2
            ? "Pin a baseline and include at least 2 runs to plot Matched-X Δ"
            : effectiveLogY || effectiveLogX
              ? "No strictly positive (> 0) data points for Log scale — switch X or Y to Lin above"
              : "No matching data points for current axis/filter"}
        </div>
      ) : (
        <div
          class="uplot-wrap"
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

          {/* Exact intersection dots right on the vertical crosshair line (across ALL synced panels!) */}
          {hover &&
            visiblePrimarySeries.map((s) => {
              const sample = hover.samples[s.id];
              if (!sample || sample.py < 0 || sample.py > hover.bboxHeight) return null;
              return (
                <div
                  key={`dot-${s.id}`}
                  class="chart-intersect-dot"
                  style={{
                    left: `${hover.bboxLeft + hover.cursorLeft}px`,
                    top: `${hover.bboxTop + sample.py}px`,
                    background: s.color,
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
                  <div key={s.id} class="chart-tooltip-row">
                    <span class="chart-tooltip-label">
                      <LineSwatch color={s.color} dash={s.dash} width={16} />
                      <span>{s.label}</span>
                    </span>
                    <span class="chart-tooltip-val">
                      {sample ? `${sample.exact ? "" : "~"}${fmtValue(sample.y, effectiveUnit, false)}` : "—"}
                      {effectiveSmooth > 0 && rawSample && (
                        <span class="chart-tooltip-raw">(raw {fmtValue(rawSample.y, effectiveUnit, false)})</span>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
