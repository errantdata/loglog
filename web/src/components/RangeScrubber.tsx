import { useMemo, useRef, useState } from "preact/hooks";
import { fmtXExact, type XYPoint } from "../lib/math";
import type { XMode } from "../lib/types";
import { axisValueToFrac, fracWindowToRange, type AxisRange } from "../lib/zoom";

export interface ScrubberSeries {
  id: string;
  color: string;
  pts: XYPoint[];
}

interface RangeScrubberProps {
  series: ScrubberSeries[];
  fullXBounds: AxisRange;
  fullYBounds: AxisRange | null;
  currentX: AxisRange | null;
  isLogX: boolean;
  isLogY: boolean;
  xMode: XMode;
  xMetric: string | null;
  padLeft?: number;
  padRight?: number;
  onChange: (nextX: AxisRange | null) => void;
  onReset: () => void;
}

const MIN_WINDOW_FRAC = 0.015;

type DragKind = "move" | "left" | "right" | "select";

interface DragState {
  kind: DragKind;
  pointerId: number;
  startClientX: number;
  startF0: number;
  startF1: number;
  anchorFrac: number;
  trackLeft: number;
  trackWidth: number;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Interactive X-axis minimap & range scrubber (mouse + touch via Pointer Events).
 * Drag the highlighted window to pan across the full run, drag either edge handle
 * to rescale X, or click/drag on the track to jump or select a window.
 */
export function RangeScrubber({
  series,
  fullXBounds,
  fullYBounds,
  currentX,
  isLogX,
  isLogY,
  xMode,
  xMetric,
  padLeft = 0,
  padRight = 0,
  onChange,
  onReset,
}: RangeScrubberProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const lastTapRef = useRef<{ time: number; x: number }>({ time: 0, x: 0 });
  const [isDragging, setIsDragging] = useState(false);

  const f0 = currentX ? axisValueToFrac(currentX[0], fullXBounds, isLogX) : 0;
  const f1 = currentX ? Math.max(f0 + MIN_WINDOW_FRAC, axisValueToFrac(currentX[1], fullXBounds, isLogX)) : 1;
  const clampedF1 = Math.min(1, f1);
  const clampedF0 = Math.max(0, Math.min(clampedF1 - MIN_WINDOW_FRAC, f0));
  const isWindowZoomed = clampedF1 - clampedF0 < 0.992;

  // Downsampled SVG polylines for the minimap sparklines
  const sparklines = useMemo(() => {
    if (!fullYBounds || fullYBounds[1] <= fullYBounds[0]) return [];
    const maxSeries = Math.min(series.length, 8);
    const out: { id: string; color: string; points: string }[] = [];
    for (let sIdx = 0; sIdx < maxSeries; sIdx++) {
      const s = series[sIdx];
      const pts = s.pts;
      if (pts.length < 2) continue;
      const step = Math.max(1, Math.floor(pts.length / 110));
      const coords: string[] = [];
      for (let i = 0; i < pts.length; i += step) {
        const p = pts[i];
        const fx = axisValueToFrac(p.x, fullXBounds, isLogX) * 1000;
        const fy = (1 - axisValueToFrac(p.y, fullYBounds, isLogY)) * 100;
        coords.push(`${fx.toFixed(1)},${fy.toFixed(1)}`);
      }
      const last = pts[pts.length - 1];
      const lastFx = axisValueToFrac(last.x, fullXBounds, isLogX) * 1000;
      const lastFy = (1 - axisValueToFrac(last.y, fullYBounds, isLogY)) * 100;
      coords.push(`${lastFx.toFixed(1)},${lastFy.toFixed(1)}`);
      out.push({ id: s.id, color: s.color, points: coords.join(" ") });
    }
    return out;
  }, [series, fullXBounds, fullYBounds, isLogX, isLogY]);

  const emitWindow = (nextF0: number, nextF1: number) => {
    onChange(fracWindowToRange(nextF0, nextF1, fullXBounds, isLogX));
  };

  const handlePointerDown = (e: PointerEvent) => {
    const track = trackRef.current;
    if (!track || (e.pointerType === "mouse" && e.button !== 0)) return;
    e.preventDefault();
    e.stopPropagation();

    const now = Date.now();
    if (now - lastTapRef.current.time < 300 && Math.abs(e.clientX - lastTapRef.current.x) < 24) {
      lastTapRef.current = { time: 0, x: 0 };
      onReset();
      return;
    }
    lastTapRef.current = { time: now, x: e.clientX };

    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return;

    const target = e.target as HTMLElement | null;
    const role = target?.dataset?.role;
    const pointerFrac = clamp01((e.clientX - rect.left) / rect.width);

    let kind: DragKind;
    let startF0 = clampedF0;
    let startF1 = clampedF1;

    if (role === "left") {
      kind = "left";
    } else if (role === "right") {
      kind = "right";
    } else if (role === "window" && isWindowZoomed) {
      kind = "move";
    } else if (isWindowZoomed) {
      // Clicking/tapping outside the window jumps the window center right to the pointer and lets you keep dragging!
      const span = clampedF1 - clampedF0;
      let nextF0 = pointerFrac - span / 2;
      let nextF1 = nextF0 + span;
      if (nextF0 < 0) {
        nextF0 = 0;
        nextF1 = span;
      }
      if (nextF1 > 1) {
        nextF1 = 1;
        nextF0 = 1 - span;
      }
      startF0 = nextF0;
      startF1 = nextF1;
      kind = "move";
      emitWindow(nextF0, nextF1);
    } else {
      // Unzoomed track: drag to select an X window directly
      kind = "select";
    }

    dragRef.current = {
      kind,
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startF0,
      startF1,
      anchorFrac: pointerFrac,
      trackLeft: rect.left,
      trackWidth: rect.width,
    };
    setIsDragging(true);
    try {
      track.setPointerCapture(e.pointerId);
    } catch {
      // Ignore if pointer capture isn't supported
    }
  };

  const handlePointerMove = (e: PointerEvent) => {
    const d = dragRef.current;
    if (!d || e.pointerId !== d.pointerId) return;
    e.preventDefault();

    const df = (e.clientX - d.startClientX) / d.trackWidth;
    if (d.kind === "move") {
      const span = d.startF1 - d.startF0;
      let nextF0 = d.startF0 + df;
      let nextF1 = d.startF1 + df;
      if (nextF0 < 0) {
        nextF0 = 0;
        nextF1 = span;
      }
      if (nextF1 > 1) {
        nextF1 = 1;
        nextF0 = 1 - span;
      }
      emitWindow(nextF0, nextF1);
    } else if (d.kind === "left") {
      const nextF0 = Math.max(0, Math.min(d.startF1 - MIN_WINDOW_FRAC, d.startF0 + df));
      emitWindow(nextF0, d.startF1);
    } else if (d.kind === "right") {
      const nextF1 = Math.min(1, Math.max(d.startF0 + MIN_WINDOW_FRAC, d.startF1 + df));
      emitWindow(d.startF0, nextF1);
    } else if (d.kind === "select") {
      const curFrac = clamp01((e.clientX - d.trackLeft) / d.trackWidth);
      if (Math.abs(curFrac - d.anchorFrac) >= MIN_WINDOW_FRAC) {
        emitWindow(Math.min(d.anchorFrac, curFrac), Math.max(d.anchorFrac, curFrac));
      }
    }
  };

  const finishDrag = (e: PointerEvent) => {
    const d = dragRef.current;
    if (!d || e.pointerId !== d.pointerId) return;
    dragRef.current = null;
    setIsDragging(false);
    try {
      trackRef.current?.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore
    }
  };

  const activeRange = currentX ?? fullXBounds;
  const rangeLabel = `${fmtXExact(activeRange[0], xMode, xMetric)} – ${fmtXExact(activeRange[1], xMode, xMetric)}`;

  return (
    <div
      class={`range-scrubber ${isDragging ? "dragging" : ""}`}
      style={{
        paddingLeft: padLeft > 0 ? `${padLeft}px` : undefined,
        paddingRight: padRight > 0 ? `${padRight}px` : undefined,
      }}
    >
      <div
        ref={trackRef}
        class="range-scrubber-track"
        role="group"
        aria-label={`X-axis overview scrubber (${rangeLabel})`}
        title="Drag window to pan X · Drag edge handles to rescale X · Double-click to reset"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
      >
        <svg class="range-scrubber-svg" viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
          {sparklines.map((sp) => (
            <polyline
              key={sp.id}
              points={sp.points}
              fill="none"
              stroke={sp.color}
              stroke-width="2.2"
              stroke-opacity="0.55"
              vector-effect="non-scaling-stroke"
            />
          ))}
        </svg>

        {/* Dimmed curtains outside active viewport */}
        {clampedF0 > 0.001 && (
          <div class="range-scrubber-mask left" style={{ width: `${clampedF0 * 100}%` }} />
        )}
        {clampedF1 < 0.999 && (
          <div class="range-scrubber-mask right" style={{ width: `${(1 - clampedF1) * 100}%` }} />
        )}

        {/* Active viewport window + left/right resize handles */}
        <div
          class={`range-scrubber-win ${isWindowZoomed ? "zoomed" : ""}`}
          data-role="window"
          style={{
            left: `${clampedF0 * 100}%`,
            width: `${Math.max(0.5, (clampedF1 - clampedF0) * 100)}%`,
          }}
        >
          <div class="range-scrubber-handle left" data-role="left" aria-label="Adjust X minimum">
            <span data-role="left" />
          </div>
          <div class="range-scrubber-handle right" data-role="right" aria-label="Adjust X maximum">
            <span data-role="right" />
          </div>
        </div>

        <span class="range-scrubber-readout" aria-hidden="true">
          {isWindowZoomed ? rangeLabel : "Drag handles or track to pan / zoom X"}
        </span>
      </div>
    </div>
  );
}
