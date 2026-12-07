import type { ScalarTuple, UnitFormat, XMode } from "./types";

export interface XYPoint {
  x: number;
  y: number;
  step: number;
  wall: number;
}

/** Exponential moving average with bias correction disabled (matches :6007 monitor). */
export function applyEma(pts: XYPoint[], alpha: number): XYPoint[] {
  if (!alpha || alpha <= 0 || pts.length < 2) return pts;
  const clamped = Math.min(0.99, Math.max(0, alpha));
  const out: XYPoint[] = new Array(pts.length);
  let acc = pts[0].y;
  for (let i = 0; i < pts.length; i++) {
    acc = clamped * acc + (1 - clamped) * pts[i].y;
    out[i] = { ...pts[i], y: acc };
  }
  return out;
}

/** Linear interpolation of sorted points at x. Returns null if x is outside [minX, maxX]. */
export function interpLinear(pts: XYPoint[], x: number): number | null {
  const n = pts.length;
  if (n === 0) return null;
  if (x < pts[0].x || x > pts[n - 1].x) return null;
  if (x === pts[0].x) return pts[0].y;
  if (x === pts[n - 1].x) return pts[n - 1].y;

  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (pts[mid].x <= x) lo = mid;
    else hi = mid;
  }
  const p0 = pts[lo];
  const p1 = pts[hi];
  if (p1.x === p0.x) return p0.y;
  const t = (x - p0.x) / (p1.x - p0.x);
  return p0.y + t * (p1.y - p0.y);
}

/** Convert scaled token metrics (e.g. progress/tokens_billions) back to full raw token counts. */
export function tokenScaleFactor(metric: string | null): number {
  if (!metric) return 1;
  const m = metric.toLowerCase();
  if (/(^|[\/_.-])billions?($|[\/_.-])/.test(m) || m.includes("tokens_b")) return 1e9;
  if (/(^|[\/_.-])millions?($|[\/_.-])/.test(m) || m.includes("tokens_m")) return 1e6;
  if (/(^|[\/_.-])thousands?($|[\/_.-])/.test(m) || m.includes("tokens_k")) return 1e3;
  return 1;
}

/** Resolve X-coordinate for every point in a run's scalar series. */
export function buildXYSeries(
  runScalars: Record<string, ScalarTuple[]> | undefined,
  metric: string,
  xMode: XMode,
  xMetric: string | null,
  tokPerStep: number | null
): XYPoint[] {
  if (!runScalars) return [];
  const raw = runScalars[metric];
  if (!raw || raw.length === 0) return [];

  // Build step -> xMetric lookup if needed
  let xLookup: { step: number; val: number }[] | null = null;
  let xScaleFactor = 1;
  let effectiveXMetric: string | null = null;

  if (xMode === "metric" && xMetric && runScalars[xMetric]?.length) {
    effectiveXMetric = xMetric;
  } else if (xMode === "tokens") {
    if (xMetric && runScalars[xMetric]?.length) {
      effectiveXMetric = xMetric;
    } else if (runScalars["cumulative_tokens"]?.length) {
      effectiveXMetric = "cumulative_tokens";
    } else if (runScalars["train/cumulative_tokens"]?.length) {
      effectiveXMetric = "train/cumulative_tokens";
    } else if (runScalars["tokens"]?.length) {
      effectiveXMetric = "tokens";
    } else if (runScalars["progress/tokens_billions"]?.length) {
      effectiveXMetric = "progress/tokens_billions";
    }
    xScaleFactor = tokenScaleFactor(effectiveXMetric);
  }

  const exactX = new Map<number, number>();
  if (effectiveXMetric) {
    const xRaw = runScalars[effectiveXMetric] || [];
    xLookup = [];
    for (const [st, , v] of xRaw) {
      const scaled = v * xScaleFactor;
      exactX.set(st, scaled);
      xLookup.push({ step: st, val: scaled });
    }
  }

  const firstWall = raw[0][1] || 0;
  const mul = tokPerStep && tokPerStep > 0 ? tokPerStep : 1;

  const pts: XYPoint[] = [];
  for (const [step, wall, val] of raw) {
    if (!Number.isFinite(val)) continue;
    let x: number;
    if (xMode === "wall") {
      x = Math.max(0, (wall - firstWall) / 3600); // elapsed hours
    } else if (effectiveXMetric && xLookup && xLookup.length > 0) {
      const hit = exactX.get(step);
      if (hit !== undefined) {
        x = hit;
      } else {
        // Linearly interpolate xMetric by step
        const interp = interpByStep(xLookup, step);
        if (interp === null) continue;
        x = interp;
      }
    } else if (xMode === "tokens" && tokPerStep && tokPerStep > 0) {
      x = step * mul;
    } else {
      x = step;
    }
    if (!Number.isFinite(x)) continue;
    pts.push({ x, y: val, step, wall });
  }
  pts.sort((a, b) => a.x - b.x);
  return pts;
}

function interpByStep(arr: { step: number; val: number }[], step: number): number | null {
  const n = arr.length;
  if (n === 0) return null;
  if (step <= arr[0].step) {
    // Allow linear scaling near origin if step >= 0 and first point > 0
    if (arr[0].step > 0 && step >= 0) {
      return (step / arr[0].step) * arr[0].val;
    }
    return arr[0].val;
  }
  if (step >= arr[n - 1].step) {
    if (n >= 2) {
      const a = arr[n - 2];
      const b = arr[n - 1];
      const ds = b.step - a.step;
      if (ds > 0) return b.val + ((step - b.step) / ds) * (b.val - a.val);
    }
    return arr[n - 1].val;
  }
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (arr[mid].step <= step) lo = mid;
    else hi = mid;
  }
  const a = arr[lo];
  const b = arr[hi];
  if (b.step === a.step) return a.val;
  return a.val + ((step - a.step) / (b.step - a.step)) * (b.val - a.val);
}

/** Compute Matched-X `run − baseline` delta points using linear interpolation on baseline. */
export function computeMatchedDelta(
  runPts: XYPoint[],
  basePts: XYPoint[]
): XYPoint[] {
  if (!runPts.length || !basePts.length) return [];
  const out: XYPoint[] = [];
  for (const p of runPts) {
    const bv = interpLinear(basePts, p.x);
    if (bv === null || !Number.isFinite(bv)) continue;
    out.push({ x: p.x, y: p.y - bv, step: p.step, wall: p.wall });
  }
  return out;
}

/**
 * Safe recursive-descent math expression evaluator over logged metric names.
 * Supports: `+`, `-`, `*`, `/`, `^`, unary `-`, parens, and functions
 * `exp`, `log`, `log10`, `sqrt`, `abs`, `min`, `max`.
 * Metric names may contain letters, digits, `_`, `/`, `.`, `-` (when wrapped in `[name]` or standard `a/b`).
 */
export function evaluateMetricExpression(
  expr: string,
  runScalars: Record<string, ScalarTuple[]> | undefined,
  xMode: XMode,
  xMetric: string | null,
  tokPerStep: number | null
): XYPoint[] {
  if (!expr.trim() || !runScalars) return [];
  const knownMetrics = Object.keys(runScalars).sort((a, b) => b.length - a.length);
  // Find referenced metrics (prefer longest matches first, also support [metric/name])
  const refs = new Set<string>();
  const normalized = expr.replace(/\[([^\]]+)\]/g, (_, name: string) => {
    const trimmed = name.trim();
    refs.add(trimmed);
    return `__M_${encodeRef(trimmed)}__`;
  });

  // Replace known metric keys appearing outside brackets
  let tokenized = normalized;
  for (const m of knownMetrics) {
    if (!m) continue;
    const escaped = m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?<![A-Za-z0-9_/.])${escaped}(?![A-Za-z0-9_/.])`, "g");
    if (re.test(tokenized)) {
      refs.add(m);
      tokenized = tokenized.replace(re, `__M_${encodeRef(m)}__`);
    }
  }
  if (refs.size === 0) return [];

  const refSeries = new Map<string, XYPoint[]>();
  const allXSet = new Set<number>();
  for (const m of refs) {
    const pts = buildXYSeries(runScalars, m, xMode, xMetric, tokPerStep);
    if (!pts.length) return [];
    refSeries.set(m, pts);
    for (const p of pts) allXSet.add(p.x);
  }

  const ast = parseExpr(tokenized);
  if (!ast) return [];

  const sortedX = Array.from(allXSet).sort((a, b) => a - b);
  const out: XYPoint[] = [];
  for (const x of sortedX) {
    const env: Record<string, number> = {};
    let ok = true;
    let step = 0;
    let wall = 0;
    for (const [m, pts] of refSeries.entries()) {
      const v = interpLinear(pts, x);
      if (v === null) {
        ok = false;
        break;
      }
      env[`__M_${encodeRef(m)}__`] = v;
      step = pts[0].step;
      wall = pts[0].wall;
    }
    if (!ok) continue;
    const val = evalAst(ast, env);
    if (val !== null && Number.isFinite(val)) {
      out.push({ x, y: val, step, wall });
    }
  }
  return out;
}

function encodeRef(name: string): string {
  return Array.from(name)
    .map((c) => c.charCodeAt(0).toString(16).padStart(2, "0"))
    .join("");
}

type AstNode =
  | { op: "num"; v: number }
  | { op: "var"; name: string }
  | { op: "neg"; a: AstNode }
  | { op: "bin"; fn: string; a: AstNode; b: AstNode }
  | { op: "call"; fn: string; args: AstNode[] };

function parseExpr(src: string): AstNode | null {
  const tokens = src.match(/[A-Za-z_][A-Za-z0-9_]*|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[+\-*/^(),]/g);
  if (!tokens || !tokens.length) return null;
  let pos = 0;
  const peek = () => tokens[pos];
  const eat = () => tokens[pos++];

  function parseAdd(): AstNode {
    let left = parseMul();
    while (peek() === "+" || peek() === "-") {
      const fn = eat();
      left = { op: "bin", fn, a: left, b: parseMul() };
    }
    return left;
  }
  function parseMul(): AstNode {
    let left = parsePow();
    while (peek() === "*" || peek() === "/") {
      const fn = eat();
      left = { op: "bin", fn, a: left, b: parsePow() };
    }
    return left;
  }
  function parsePow(): AstNode {
    let left = parseUnary();
    if (peek() === "^") {
      eat();
      left = { op: "bin", fn: "^", a: left, b: parsePow() };
    }
    return left;
  }
  function parseUnary(): AstNode {
    if (peek() === "-") {
      eat();
      return { op: "neg", a: parseUnary() };
    }
    if (peek() === "+") {
      eat();
      return parseUnary();
    }
    return parseAtom();
  }
  function parseAtom(): AstNode {
    const t = peek();
    if (t === "(") {
      eat();
      const inner = parseAdd();
      if (peek() === ")") eat();
      return inner;
    }
    if (t && /^\d/.test(t)) {
      eat();
      return { op: "num", v: parseFloat(t) };
    }
    if (t && /^[A-Za-z_]/.test(t)) {
      eat();
      if (peek() === "(") {
        eat();
        const args: AstNode[] = [];
        if (peek() !== ")") {
          args.push(parseAdd());
          while (peek() === ",") {
            eat();
            args.push(parseAdd());
          }
        }
        if (peek() === ")") eat();
        return { op: "call", fn: t.toLowerCase(), args };
      }
      return { op: "var", name: t };
    }
    throw new Error("Unexpected token");
  }

  try {
    const node = parseAdd();
    return pos === tokens.length ? node : null;
  } catch {
    return null;
  }
}

function evalAst(node: AstNode, env: Record<string, number>): number | null {
  switch (node.op) {
    case "num":
      return node.v;
    case "var":
      return node.name in env ? env[node.name] : null;
    case "neg": {
      const a = evalAst(node.a, env);
      return a === null ? null : -a;
    }
    case "bin": {
      const a = evalAst(node.a, env);
      const b = evalAst(node.b, env);
      if (a === null || b === null) return null;
      if (node.fn === "+") return a + b;
      if (node.fn === "-") return a - b;
      if (node.fn === "*") return a * b;
      if (node.fn === "/") return b === 0 ? null : a / b;
      if (node.fn === "^") return Math.pow(a, b);
      return null;
    }
    case "call": {
      const args = node.args.map((a) => evalAst(a, env));
      if (args.some((x) => x === null)) return null;
      const nums = args as number[];
      if (node.fn === "exp" && nums.length === 1) return Math.exp(nums[0]);
      if (node.fn === "log" && nums.length === 1) return nums[0] > 0 ? Math.log(nums[0]) : null;
      if (node.fn === "log10" && nums.length === 1) return nums[0] > 0 ? Math.log10(nums[0]) : null;
      if (node.fn === "sqrt" && nums.length === 1) return nums[0] >= 0 ? Math.sqrt(nums[0]) : null;
      if (node.fn === "abs" && nums.length === 1) return Math.abs(nums[0]);
      if (node.fn === "min" && nums.length >= 1) return Math.min(...nums);
      if (node.fn === "max" && nums.length >= 1) return Math.max(...nums);
      return null;
    }
  }
}

// --- Formatting helpers (matching :6007 polish) ---

export function fmtTokens(t: number): string {
  const abs = Math.abs(t);
  if (abs >= 1e12) return (t / 1e12).toFixed(2) + "T";
  if (abs >= 1e9) {
    const v = t / 1e9;
    return v.toFixed(abs >= 10e9 ? 1 : 2).replace(/\.00$/, "") + "B";
  }
  if (abs >= 1e6) return (t / 1e6).toFixed(abs >= 100e6 ? 0 : 1).replace(/\.0$/, "") + "M";
  if (abs >= 1e3) return (t / 1e3).toFixed(1).replace(/\.0$/, "") + "K";
  return String(Math.round(t));
}

export function fmtStep(s: number): string {
  const abs = Math.abs(s);
  if (abs >= 1e6) return (s / 1e6).toFixed(1) + "M";
  if (abs >= 1e3) return (s / 1e3).toFixed(abs >= 10e3 ? 1 : 1).replace(/\.0$/, "") + "K";
  return String(Math.round(s));
}

export function fmtWallHours(h: number): string {
  if (h < 1) return `${Math.round(h * 60)}m`;
  if (h < 24) return `${h.toFixed(1)}h`;
  return `${(h / 24).toFixed(1)}d`;
}

export function fmtX(val: number, xMode: XMode, xMetric: string | null): string {
  if (!Number.isFinite(val)) return "";
  if (xMode === "tokens") return fmtTokens(val);
  if (xMode === "wall") return fmtWallHours(val);
  if (xMode === "metric") {
    if (xMetric && xMetric.includes("tokens") && val >= 1e5) return fmtTokens(val);
    return fmtAuto(val);
  }
  return fmtStep(val);
}

/** Exact high-precision X formatter for cursor tooltip & synced crosshair readouts. */
export function fmtXExact(val: number, xMode: XMode, xMetric: string | null): string {
  if (!Number.isFinite(val)) return "";
  if (xMode === "step") return Math.round(val).toLocaleString();
  if (xMode === "tokens") return fmtTokens(val);
  if (xMode === "wall") return val < 1 ? `${(val * 60).toFixed(1)}m` : `${val.toFixed(2)}h`;
  if (xMode === "metric") {
    if (xMetric && xMetric.includes("tokens") && val >= 1e5) return fmtTokens(val);
    return fmtAuto(val);
  }
  return Math.round(val).toLocaleString();
}

export function fmtAuto(v: number): string {
  if (!Number.isFinite(v)) return "—";
  const abs = Math.abs(v);
  if (abs === 0) return "0";
  if (abs >= 1e6) return fmtTokens(v);
  if (abs >= 1000) return v.toLocaleString(undefined, { maximumFractionDigits: 1 });
  if (abs >= 10) return v.toFixed(2);
  if (abs >= 0.01) return v.toFixed(4);
  return v.toExponential(2);
}

export function fmtTickAuto(v: number, span?: number): string {
  if (!Number.isFinite(v)) return "";
  const abs = Math.abs(v);
  if (abs === 0) return "0";
  if (abs >= 1e6) return fmtTokens(v);
  if (abs >= 1e4) return `${(v / 1e3).toFixed(1).replace(/\.0$/, "")}K`;
  if (abs < 1e-2) return v.toExponential(1).replace("e-0", "e-").replace("e+0", "e+");
  const refSpan = span && span > 0 ? span : abs;
  if (refSpan < 0.01) return v.toFixed(4);
  if (refSpan < 0.1) return v.toFixed(3);
  if (refSpan < 2) return v.toFixed(2);
  if (refSpan < 20) return v.toFixed(1);
  return String(Math.round(v));
}

export function fmtValue(
  v: number | null | undefined,
  unit: UnitFormat = "auto",
  compact = false,
  span?: number
): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  switch (unit) {
    case "nats": {
      const abs = Math.abs(v);
      if (!compact) {
        return abs > 0 && abs < 1e-3 ? v.toExponential(2) : v.toFixed(4);
      }
      if (abs > 0 && abs < 1e-2) {
        return v.toExponential(1).replace("e-0", "e-").replace("e+0", "e+");
      }
      if (abs > 0 && abs < 0.1) return v.toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
      const ref = span && span > 0 ? span : abs;
      return ref < 0.1 ? v.toFixed(3) : ref < 2 ? v.toFixed(2) : v.toFixed(1);
    }
    case "pct": {
      const scaled = Math.abs(v) <= 1.0001 ? v * 100 : v;
      if (!compact) return `${scaled.toFixed(2)}%`;
      const ref = span && span > 0 ? (Math.abs(v) <= 1.0001 ? span * 100 : span) : Math.abs(scaled);
      return ref < 2 ? `${scaled.toFixed(1)}%` : `${Math.round(scaled)}%`;
    }
    case "kps":
      return Math.abs(v) >= 1000 ? `${(v / 1000).toFixed(Math.abs(v) >= 1e4 ? 0 : 1)}K/s` : `${Math.round(v)}/s`;
    case "delta": {
      const sign = v >= 0 ? "+" : "";
      if (!compact) return `${sign}${v.toFixed(4)}`;
      const ref = span && span > 0 ? span : Math.abs(v);
      return `${sign}${ref < 0.02 ? v.toFixed(4) : ref < 0.2 ? v.toFixed(3) : v.toFixed(2)}`;
    }
    case "raw":
      return compact ? fmtTickAuto(v, span) : String(v);
    default:
      return compact ? fmtTickAuto(v, span) : fmtAuto(v);
  }
}

// --- Axis tick labels ---------------------------------------------------------
// Ticks are formatted as a *set*: precision is chosen so every label is exact, which means
// neighbouring ticks can never collapse to the same text (e.g. 1050/1100/1150 → "1.1K" ×3)
// and evenly spaced ticks never look uneven (97.5% shown as "98%").

/** Fewest decimals (≤ maxD) that represent every value exactly (to float noise). */
export function exactDecimals(vals: number[], maxD = 6): number {
  for (let d = 0; d < maxD; d++) {
    const f = Math.pow(10, d);
    const ok = vals.every((v) => {
      if (!Number.isFinite(v)) return true;
      const x = v * f;
      return Math.abs(x - Math.round(x)) <= 1e-6 * Math.max(1, Math.abs(x));
    });
    if (ok) return d;
  }
  return maxD;
}

interface TickPart {
  x: number;
  suffix: string;
  /** Pre-formatted label, used as-is (zero, exponentials). */
  fixed?: string;
}

/**
 * Formats a set of ticks. Each tick is mapped to a scaled number + suffix; ticks sharing a
 * suffix share one decimal count. `strip` drops trailing zeros (log axes, x axes) instead of
 * padding every label to the same width.
 */
function formatTickSet(splits: number[], toPart: (v: number) => TickPart, opts: { strip: boolean; maxD: number; prefix?: (v: number) => string }): string[] {
  const parts = splits.map((v) => (Number.isFinite(v) ? toPart(v) : { x: NaN, suffix: "", fixed: "" }));
  const decimalsBySuffix = new Map<string, number>();
  for (const suffix of new Set(parts.filter((p) => p.fixed === undefined).map((p) => p.suffix))) {
    const xs = parts.filter((p) => p.fixed === undefined && p.suffix === suffix).map((p) => p.x);
    decimalsBySuffix.set(suffix, exactDecimals(xs, opts.maxD));
  }
  return parts.map((p, i) => {
    if (p.fixed !== undefined) return p.fixed;
    let txt = p.x.toFixed(decimalsBySuffix.get(p.suffix) ?? 0);
    if (opts.strip && txt.includes(".")) txt = txt.replace(/0+$/, "").replace(/\.$/, "");
    if (/^-0(\.0*)?$/.test(txt)) txt = txt.slice(1);
    return `${opts.prefix ? opts.prefix(splits[i]) : ""}${txt}${p.suffix}`;
  });
}

/** Mantissa-exact exponential labels for tiny values (6.0e-5, 1.25e-4). */
function expTickParts(splits: number[], minDecimals: number): Map<number, string> {
  const mant = splits.map((v) => (v === 0 || !Number.isFinite(v) ? 0 : v / Math.pow(10, Math.floor(Math.log10(Math.abs(v))))));
  const d = Math.max(minDecimals, exactDecimals(mant, 3));
  const out = new Map<number, string>();
  splits.forEach((v) => {
    if (v === 0 || !Number.isFinite(v)) return;
    out.set(v, v.toExponential(d).replace("e-0", "e-").replace("e+0", "e+"));
  });
  return out;
}

function magnitudePart(v: number, units: [number, string][]): TickPart {
  const abs = Math.abs(v);
  for (const [scale, suffix] of units) {
    if (abs >= scale) return { x: v / scale, suffix };
  }
  return { x: v, suffix: "" };
}

const SI_UNITS: [number, string][] = [
  [1e12, "T"],
  [1e9, "B"],
  [1e6, "M"],
  [1e3, "K"],
];

/** Plain numbers for small magnitudes, K/M/B/T for large, exponentials for tiny — all collision-free. */
function numericTicks(splits: number[], strip: boolean, maxD: number, suffix = "", prefix?: (v: number) => string): string[] {
  const finite = splits.filter((v) => Number.isFinite(v) && v !== 0);
  const maxAbs = finite.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  const tiny = maxAbs > 0 && maxAbs < 1e-2;
  const exps = tiny || strip ? expTickParts(splits.filter((v) => Math.abs(v) < 1e-2), strip ? 0 : 1) : new Map<number, string>();
  return formatTickSet(
    splits,
    (v) => {
      // Zero matches its neighbours' precision on linear axes ("0.0" beside "0.5"); bare elsewhere.
      if (v === 0 && (strip || tiny || maxAbs >= 1e4)) return { x: 0, suffix: "", fixed: "0" };
      if (exps.has(v)) return { x: v, suffix: "", fixed: `${prefix ? prefix(v) : ""}${exps.get(v)}${suffix}` };
      if (maxAbs >= 1e4) {
        const p = magnitudePart(v, SI_UNITS);
        return { x: p.x, suffix: p.suffix + suffix };
      }
      return { x: v, suffix };
    },
    { strip, maxD, prefix }
  );
}

/** X-axis tick labels (also used by the SVG exporter). */
export function fmtXTicks(splits: number[], xMode: XMode, xMetric: string | null): string[] {
  if (xMode === "step") {
    const maxAbs = splits.reduce((m, v) => (Number.isFinite(v) ? Math.max(m, Math.abs(v)) : m), 0);
    // Below 10K, "1,050" is as short as "1.05K" and needs no mental conversion.
    if (maxAbs < 1e4) return formatTickSet(splits, (v) => ({ x: v, suffix: "" }), { strip: true, maxD: 2 }).map((t) => groupThousands(t));
    return numericTicks(splits, true, 3);
  }
  if (xMode === "tokens") return numericTicks(splits, true, 3);
  if (xMode === "wall") {
    const maxH = splits.reduce((m, v) => (Number.isFinite(v) ? Math.max(m, Math.abs(v)) : m), 0);
    const [scale, suffix] = maxH < 1 ? [1 / 60, "m"] : maxH < 48 ? [1, "h"] : [24, "d"];
    return formatTickSet(splits, (v) => (v === 0 ? { x: 0, suffix: "", fixed: "0" } : { x: v / scale, suffix }), { strip: true, maxD: 2 });
  }
  if (xMetric && xMetric.includes("tokens")) return numericTicks(splits, true, 3);
  return numericTicks(splits, true, 4);
}

function groupThousands(t: string): string {
  const m = /^(-?)(\d+)(\..*)?$/.exec(t);
  if (!m) return t;
  return m[1] + m[2].replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (m[3] || "");
}

/** True when plotted values look like fractions (0–1) rather than percentages (0–100). */
export function isFractionData(series: { pts: XYPoint[] }[]): boolean {
  let max = 0;
  for (const s of series) for (const p of s.pts) if (Number.isFinite(p.y)) max = Math.max(max, Math.abs(p.y));
  return max <= 1.0001;
}

/**
 * Y-axis tick labels for a panel's unit. `logScale` keeps multi-decade axes from padding
 * "0.001 … 100.000". For percentages, `pctFraction` says whether the *data* is a 0–1 fraction;
 * it must come from the data, not the ticks — a padded axis can tick past 1.0 (e.g. 1.025)
 * while the data is still fractional.
 */
export function fmtValueTicks(
  splits: number[],
  unit: UnitFormat = "auto",
  logScale = false,
  pctFraction?: boolean
): string[] {
  const strip = logScale;
  switch (unit) {
    case "pct": {
      const maxAbs = splits.reduce((m, v) => (Number.isFinite(v) ? Math.max(m, Math.abs(v)) : m), 0);
      const k = (pctFraction ?? maxAbs <= 1.5) ? 100 : 1;
      return formatTickSet(splits, (v) => ({ x: v * k, suffix: "%" }), { strip, maxD: 3 });
    }
    case "kps": {
      const maxAbs = splits.reduce((m, v) => (Number.isFinite(v) ? Math.max(m, Math.abs(v)) : m), 0);
      return formatTickSet(splits, (v) => (maxAbs >= 1000 ? { x: v / 1000, suffix: "K/s" } : { x: v, suffix: "/s" }), { strip, maxD: 2 });
    }
    case "delta":
      return numericTicks(splits, strip, 4, "", (v) => (v > 0 ? "+" : ""));
    default:
      return numericTicks(splits, strip, 4);
  }
}

/** Generate clean log10 tick splits that work for BOTH multi-decade AND narrow scaling-law spans (e.g. [2.4, 3.2]). */
export function niceLogSplits(minV: number, maxV: number, maxTicks = 7): number[] {
  if (!Number.isFinite(minV) || !Number.isFinite(maxV) || minV <= 0 || maxV <= minV) {
    return minV > 0 ? [minV] : [];
  }
  const logMin = Math.log10(minV);
  const logMax = Math.log10(maxV);
  const decades = logMax - logMin;

  // Multi-decade range: powers of 10 + optional 2, 5 subdivisions
  if (decades >= 1.2) {
    const loE = Math.floor(logMin);
    const hiE = Math.ceil(logMax);
    const mults = decades > 4 ? [1] : decades > 2.2 ? [1, 3] : [1, 2, 5];
    const out: number[] = [];
    for (let e = loE; e <= hiE; e++) {
      const base = Math.pow(10, e);
      for (const m of mults) {
        const v = m * base;
        if (v >= minV * 0.995 && v <= maxV * 1.005) out.push(v);
      }
    }
    if (out.length >= 2) return out;
  }

  // Narrow range (< 1.2 decades, e.g. eval loss 2.4 -> 3.3 or steps 500 -> 2500):
  // Generate clean nice linear-spaced values inside [minV, maxV] so the axis is never empty!
  const rawStep = (maxV - minV) / Math.max(2, maxTicks - 1);
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / mag;
  const step = norm < 1.5 ? mag : norm < 3 ? 2 * mag : norm < 7 ? 5 * mag : 10 * mag;
  const start = Math.ceil(minV / step) * step;
  const out: number[] = [];
  for (let v = start; v <= maxV + step * 1e-6 && out.length < maxTicks + 4; v += step) {
    if (v > 0) out.push(Number(v.toPrecision(6)));
  }
  return out.length >= 2 ? out : [minV, maxV];
}

export function inferUnitForMetric(metric: string): UnitFormat {
  const m = metric.toLowerCase();
  if (m.includes("loss")) return "nats";
  if (
    m.includes("acc") ||
    m.includes("pct") ||
    m.includes("util") ||
    m.includes("efficiency") ||
    m.endsWith("_p") ||
    m.includes("/macro_p") ||
    m.includes("_p/")
  ) {
    return "pct";
  }
  if (m.includes("tokens_per_second") || m.includes("tok_per_s")) return "kps";
  return "auto";
}

/** Generate clean publication-grade vector SVG from plotted series data. */
export function buildPublicationSvg(params: {
  title: string;
  subtitle?: string;
  xLabel: string;
  yLabel: string;
  xMode: XMode;
  xMetric: string | null;
  logX: boolean;
  logY: boolean;
  unit: UnitFormat;
  zeroLine?: boolean;
  series: { label: string; color: string; pts: XYPoint[]; dash?: number[] }[];
  width?: number;
  height?: number;
}): string {
  const W = params.width || 880;
  const H = params.height || 400;
  const M = { top: 44, right: 24, bottom: 52, left: 68 };
  const pw = W - M.left - M.right;
  const ph = H - M.top - M.bottom;

  const filtered = params.series.map((s) => ({
    ...s,
    pts: s.pts.filter(
      (p) =>
        Number.isFinite(p.x) &&
        Number.isFinite(p.y) &&
        (!params.logX || p.x > 0) &&
        (!params.logY || p.y > 0)
    ),
  }));
  const allPts = filtered.flatMap((s) => s.pts);
  if (!allPts.length) return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"></svg>`;

  const rawMinX = Math.min(...allPts.map((p) => p.x));
  const rawMaxX = Math.max(...allPts.map((p) => p.x));
  const minX = params.logX ? rawMinX : rawMinX;
  const maxX = rawMaxX === minX ? minX + 1 : rawMaxX * (params.logX ? 1.05 : 1.02);

  let minY = Math.min(...allPts.map((p) => p.y));
  let maxY = Math.max(...allPts.map((p) => p.y));
  if (params.logY) {
    minY = Math.max(1e-9, minY * 0.96);
    maxY = maxY * 1.04;
  } else {
    const pad = Math.max(1e-6, (maxY - minY) * 0.08);
    minY -= pad;
    maxY += pad;
  }

  const sx = (x: number) =>
    params.logX
      ? M.left + ((Math.log10(x) - Math.log10(minX)) / Math.max(1e-9, Math.log10(maxX) - Math.log10(minX))) * pw
      : M.left + ((x - minX) / Math.max(1e-9, maxX - minX)) * pw;
  const sy = (y: number) =>
    params.logY
      ? M.top + (1 - (Math.log10(y) - Math.log10(minY)) / Math.max(1e-9, Math.log10(maxY) - Math.log10(minY))) * ph
      : M.top + (1 - (y - minY) / Math.max(1e-9, maxY - minY)) * ph;

  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const xTicks = sampleTicks(minX, maxX, params.logX, 6);
  const yTicks = sampleTicks(minY, maxY, params.logY, 5);

  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" style="background:#ffffff;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif">`,
    `<text x="${M.left}" y="22" font-size="14" font-weight="600" fill="#1f2328">${esc(params.title)}</text>`,
  ];
  if (params.subtitle) {
    lines.push(`<text x="${M.left}" y="36" font-size="10.5" fill="#59636e" font-family="ui-monospace,Menlo,monospace">${esc(params.subtitle)}</text>`);
  }

  // Grid & ticks
  const xLabels = fmtXTicks(xTicks, params.xMode, params.xMetric);
  const yLabels = fmtValueTicks(yTicks, params.unit, params.logY, isFractionData(params.series));
  xTicks.forEach((xt, i) => {
    const x = sx(xt);
    lines.push(`<line x1="${x.toFixed(1)}" y1="${M.top}" x2="${x.toFixed(1)}" y2="${M.top + ph}" stroke="#e5e9ee" stroke-dasharray="2,3" />`);
    lines.push(`<text x="${x.toFixed(1)}" y="${M.top + ph + 16}" text-anchor="middle" font-size="10.5" fill="#59636e" font-family="ui-monospace,Menlo,monospace">${esc(xLabels[i])}</text>`);
  });
  yTicks.forEach((yt, i) => {
    const y = sy(yt);
    lines.push(`<line x1="${M.left}" y1="${y.toFixed(1)}" x2="${M.left + pw}" y2="${y.toFixed(1)}" stroke="#e5e9ee" stroke-dasharray="2,3" />`);
    lines.push(`<text x="${M.left - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" font-size="10.5" fill="#59636e" font-family="ui-monospace,Menlo,monospace">${esc(yLabels[i])}</text>`);
  });
  if (params.zeroLine && !params.logY && minY < 0 && maxY > 0) {
    const zy = sy(0);
    lines.push(`<line x1="${M.left}" y1="${zy.toFixed(1)}" x2="${M.left + pw}" y2="${zy.toFixed(1)}" stroke="#59636e" stroke-width="1.2" stroke-dasharray="5,3" />`);
  }
  lines.push(`<rect x="${M.left}" y="${M.top}" width="${pw}" height="${ph}" fill="none" stroke="#d0d7de" />`);
  lines.push(`<text x="${M.left + pw / 2}" y="${H - 12}" text-anchor="middle" font-size="11.5" fill="#1f2328">${esc(params.xLabel)}</text>`);
  lines.push(`<text transform="rotate(-90)" x="${-(M.top + ph / 2)}" y="16" text-anchor="middle" font-size="11.5" fill="#1f2328">${esc(params.yLabel)}</text>`);

  // Series paths
  for (const s of filtered) {
    if (!s.pts.length) continue;
    const d = s.pts.map((p, i) => `${i === 0 ? "M" : "L"}${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join(" ");
    const dash = s.dash?.length ? ` stroke-dasharray="${s.dash.join(",")}"` : "";
    lines.push(`<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2"${dash} stroke-linejoin="round" stroke-linecap="round" />`);
  }

  // Legend top-right
  let lx = W - M.right;
  for (const s of [...filtered].reverse()) {
    const estW = s.label.length * 6.8 + 22;
    lx -= estW;
    const dash = s.dash?.length ? ` stroke-dasharray="${s.dash.join(",")}"` : "";
    lines.push(`<line x1="${lx}" y1="22" x2="${lx + 12}" y2="22" stroke="${s.color}" stroke-width="2.5"${dash} />`);
    lines.push(`<text x="${lx + 16}" y="25.5" font-size="10.5" fill="#1f2328">${esc(s.label)}</text>`);
  }

  lines.push("</svg>");
  return lines.join("\n");
}

function sampleTicks(minV: number, maxV: number, isLog: boolean, count: number): number[] {
  if (isLog) {
    const lo = Math.floor(Math.log10(Math.max(1e-9, minV)));
    const hi = Math.ceil(Math.log10(Math.max(1e-9, maxV)));
    const out: number[] = [];
    for (let e = lo; e <= hi; e++) {
      for (const m of [1, 2, 5]) {
        const v = m * Math.pow(10, e);
        if (v >= minV * 0.99 && v <= maxV * 1.01) out.push(v);
      }
    }
    return out.length ? out : [minV, maxV];
  }
  const span = maxV - minV;
  if (span <= 0) return [minV];
  const raw = span / count;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = norm < 1.5 ? mag : norm < 3 ? 2 * mag : norm < 7 ? 5 * mag : 10 * mag;
  const start = Math.ceil(minV / step) * step;
  const out: number[] = [];
  for (let v = start; v <= maxV + step * 1e-6; v += step) out.push(v);
  return out;
}
