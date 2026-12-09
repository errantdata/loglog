/**
 * Pure data-space zoom, pan, axis-gutter rescale, scrubber, and anisotropic
 * two-finger pinch helpers for linear and log10 axes.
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

/** Map a data coordinate inside `bounds` to normalized `[0, 1]` (linear or log10). */
export function axisValueToFrac(v: number, bounds: AxisRange, isLog: boolean): number {
  if (!isValidRange(bounds, isLog) || !Number.isFinite(v)) return 0;
  const bMin = fwd(bounds[0], isLog);
  const bMax = fwd(bounds[1], isLog);
  const bSpan = bMax - bMin;
  if (bSpan <= 0) return 0;
  return clamp01((fwd(v, isLog) - bMin) / bSpan);
}

/** Map a normalized `[0, 1]` fraction back to a data coordinate inside `bounds`. */
export function axisFracToValue(frac: number, bounds: AxisRange, isLog: boolean): number {
  if (!isValidRange(bounds, isLog) || !Number.isFinite(frac)) return bounds[0];
  const bMin = fwd(bounds[0], isLog);
  const bMax = fwd(bounds[1], isLog);
  return inv(bMin + clamp01(frac) * (bMax - bMin), isLog);
}

/** Convert a normalized `[f0, f1]` window inside `bounds` into an AxisRange (or `null` if full). */
export function fracWindowToRange(
  f0: number,
  f1: number,
  bounds: AxisRange,
  isLog: boolean
): AxisRange | null {
  if (!isValidRange(bounds, isLog)) return null;
  const a = clamp01(Math.min(f0, f1));
  const b = clamp01(Math.max(f0, f1));
  if (b - a >= 0.995) return null;
  const minFrac = 1e-4;
  const loF = a;
  const hiF = Math.min(1, Math.max(loF + minFrac, b));
  const lo = axisFracToValue(loF, bounds, isLog);
  const hi = axisFracToValue(hiF, bounds, isLog);
  if (!isValidRange([lo, hi], isLog)) return null;
  return [lo, hi];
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
 * Direct axis-gutter drag rescale (TradingView / Plotly style):
 * `signedZoomOutPx < 0` stretches (zooms in); `signedZoomOutPx > 0` compresses (zooms out).
 *
 * Returns `null` when zoomed all the way back out to `bounds`.
 */
export function computeAxisGutterZoom(
  start: AxisRange,
  bounds: AxisRange,
  signedZoomOutPx: number,
  axisLengthPx: number,
  isLog: boolean,
  anchorFrac = 0.5
): AxisRange | null {
  if (!Number.isFinite(signedZoomOutPx)) return start;
  const denom = Math.max(80, axisLengthPx * 0.45);
  const clamped = Math.max(-4, Math.min(4, signedZoomOutPx / denom));
  const factor = Math.exp(clamped);
  return computeZoomRange(start, bounds, factor, anchorFrac, isLog);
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

/**
 * Compute independent X and Y pinch scale factors from two-finger vectors.
 *
 * - Mostly horizontal fingers (|dy| < 0.4 * |dx|) -> scales ONLY X (`factorY = 1`)
 * - Mostly vertical fingers (|dx| < 0.4 * |dy|) -> scales ONLY Y (`factorX = 1`)
 * - Diagonal fingers -> scales X from horizontal spread and Y from vertical spread independently
 */
export function computeAnisotropicPinchFactors(
  startDx: number,
  startDy: number,
  curDx: number,
  curDy: number
): { factorX: number; factorY: number } {
  const sAbsX = Math.abs(startDx);
  const sAbsY = Math.abs(startDy);
  const cAbsX = Math.abs(curDx);
  const cAbsY = Math.abs(curDy);
  const startDist = Math.max(24, Math.hypot(sAbsX, sAbsY));
  const curDist = Math.max(24, Math.hypot(cAbsX, cAbsY));
  const isoFactor = startDist / curDist;

  // Predominantly horizontal gesture: rescale X cleanly without unintended Y drift
  if (sAbsY < sAbsX * 0.4) {
    return { factorX: isoFactor, factorY: 1 };
  }
  // Predominantly vertical gesture: rescale Y cleanly without unintended X drift
  if (sAbsX < sAbsY * 0.4) {
    return { factorX: 1, factorY: isoFactor };
  }
  // Diagonal gesture: independent X and Y stretch/compress
  const factorX = sAbsX >= 28 ? Math.max(24, sAbsX) / Math.max(24, cAbsX) : isoFactor;
  const factorY = sAbsY >= 28 ? Math.max(24, sAbsY) / Math.max(24, cAbsY) : isoFactor;
  return { factorX, factorY };
}
