/**
 * Pure data-space zoom, pan, and two-finger pinch helpers for linear and log10 axes.
 *
 * All calculations operate in normalized coordinate space (`u = v` for linear,
 * `u = log10(v)` for log10) so zooming around a pointer or pinch midpoint feels
 * uniform and mathematically exact on both linear and log scaling curves.
 */

export type AxisRange = [number, number];

const LOG_EPS = 1e-12;

function fwd(v: number, isLog: boolean): number {
  return isLog ? Math.log10(Math.max(LOG_EPS, v)) : v;
}

function inv(u: number, isLog: boolean): number {
  return isLog ? 10 ** u : u;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function isValidRange(r: AxisRange, isLog: boolean): boolean {
  return (
    Number.isFinite(r[0]) &&
    Number.isFinite(r[1]) &&
    r[1] > r[0] &&
    (!isLog || r[0] > 0)
  );
}

/** Convert wheel delta into a symmetric positive zoom factor (< 1 zooms in, > 1 zooms out). */
export function wheelDeltaToZoomFactor(deltaY: number, deltaMode: number, isPinchGesture: boolean): number {
  const px = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 400 : deltaY;
  const clamped = Math.max(-240, Math.min(240, px));
  const sensitivity = isPinchGesture ? 0.008 : 0.0018;
  return Math.exp(clamped * sensitivity);
}

/**
 * Zoom an axis range around `anchorFrac` (0 = min edge, 1 = max edge).
 *
 * Returns `null` when zooming out reaches the full bounds (signaling axis reset).
 */
export function computeZoomRange(
  cur: AxisRange,
  bounds: AxisRange,
  factor: number,
  anchorFrac: number,
  isLog: boolean
): AxisRange | null {
  if (!isValidRange(cur, isLog) || !isValidRange(bounds, isLog) || !Number.isFinite(factor) || factor <= 0) {
    return null;
  }

  const uMin = fwd(cur[0], isLog);
  const uMax = fwd(cur[1], isLog);
  const uSpan = uMax - uMin;

  const bMin = fwd(bounds[0], isLog);
  const bMax = fwd(bounds[1], isLog);
  const bSpan = bMax - bMin;
  if (uSpan <= 0 || bSpan <= 0) return null;

  const rawNextSpan = uSpan * factor;
  if (factor > 1 && rawNextSpan >= bSpan * 0.995) {
    return null;
  }

  const minSpan = isLog ? 1e-6 : Math.max(1e-12, bSpan * 1e-7);
  const nextSpan = Math.max(minSpan, Math.min(bSpan, rawNextSpan));
  const frac = clamp01(anchorFrac);
  const uAnchor = uMin + frac * uSpan;

  let nextUMin = uAnchor - frac * nextSpan;
  let nextUMax = nextUMin + nextSpan;

  if (nextUMin < bMin) {
    nextUMin = bMin;
    nextUMax = Math.min(bMax, bMin + nextSpan);
  }
  if (nextUMax > bMax) {
    nextUMax = bMax;
    nextUMin = Math.max(bMin, bMax - nextSpan);
  }

  const lo = inv(nextUMin, isLog);
  const hi = inv(nextUMax, isLog);
  if (!isValidRange([lo, hi], isLog)) return cur;
  return [lo, hi];
}

/**
 * Pan an axis range by `deltaFrac` of the current visible span, preserving zoom width
 * and clamping cleanly at `bounds`.
 *
 * Positive `deltaFrac` shifts the viewport toward higher values (e.g. for X, dragging the
 * canvas left corresponds to positive `deltaFrac`; for Y, dragging the canvas down pulls
 * higher Y values into view, also positive `deltaFrac`).
 */
export function computePanRange(
  start: AxisRange,
  bounds: AxisRange,
  deltaFrac: number,
  isLog: boolean
): AxisRange {
  if (!isValidRange(start, isLog) || !isValidRange(bounds, isLog) || !Number.isFinite(deltaFrac)) {
    return start;
  }

  const uMin = fwd(start[0], isLog);
  const uMax = fwd(start[1], isLog);
  const uSpan = uMax - uMin;

  const bMin = fwd(bounds[0], isLog);
  const bMax = fwd(bounds[1], isLog);
  const bSpan = bMax - bMin;
  if (uSpan <= 0 || bSpan <= 0 || uSpan >= bSpan * 0.999) {
    return start;
  }

  let nextUMin = uMin + deltaFrac * uSpan;
  let nextUMax = uMax + deltaFrac * uSpan;

  if (nextUMin < bMin) {
    nextUMin = bMin;
    nextUMax = Math.min(bMax, bMin + uSpan);
  }
  if (nextUMax > bMax) {
    nextUMax = bMax;
    nextUMin = Math.max(bMin, bMax - uSpan);
  }

  const lo = inv(nextUMin, isLog);
  const hi = inv(nextUMax, isLog);
  if (!isValidRange([lo, hi], isLog)) return start;
  return [lo, hi];
}

/**
 * Simultaneous two-finger pinch zoom + pan: keeps the data coordinate originally at
 * `startMidFrac` pinned to `curMidFrac` while scaling the visible span by `zoomFactor`
 * (`startDist / curDist`, so spreading fingers apart gives `zoomFactor < 1` = zoom in).
 *
 * Returns `null` when zooming out reaches full bounds.
 */
export function computePinchRange(
  start: AxisRange,
  bounds: AxisRange,
  startMidFrac: number,
  curMidFrac: number,
  zoomFactor: number,
  isLog: boolean
): AxisRange | null {
  if (
    !isValidRange(start, isLog) ||
    !isValidRange(bounds, isLog) ||
    !Number.isFinite(zoomFactor) ||
    zoomFactor <= 0
  ) {
    return null;
  }

  const uMin = fwd(start[0], isLog);
  const uMax = fwd(start[1], isLog);
  const uSpan = uMax - uMin;

  const bMin = fwd(bounds[0], isLog);
  const bMax = fwd(bounds[1], isLog);
  const bSpan = bMax - bMin;
  if (uSpan <= 0 || bSpan <= 0) return null;

  const rawNextSpan = uSpan * zoomFactor;
  if (zoomFactor > 1 && rawNextSpan >= bSpan * 0.995) {
    return null;
  }

  const minSpan = isLog ? 1e-6 : Math.max(1e-12, bSpan * 1e-7);
  const nextSpan = Math.max(minSpan, Math.min(bSpan, rawNextSpan));

  const uAnchor = uMin + clamp01(startMidFrac) * uSpan;
  let nextUMin = uAnchor - clamp01(curMidFrac) * nextSpan;
  let nextUMax = nextUMin + nextSpan;

  if (nextUMin < bMin) {
    nextUMin = bMin;
    nextUMax = Math.min(bMax, bMin + nextSpan);
  }
  if (nextUMax > bMax) {
    nextUMax = bMax;
    nextUMin = Math.max(bMin, bMax - nextSpan);
  }

  const lo = inv(nextUMin, isLog);
  const hi = inv(nextUMax, isLog);
  if (!isValidRange([lo, hi], isLog)) return start;
  return [lo, hi];
}
