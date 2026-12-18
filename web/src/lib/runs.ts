/**
 * Run sorting and intelligent sweep detection / bundling utilities.
 *
 * Sweep detection combines four ordered signals so normal A/B comparisons stay
 * unbundled while hyperparameter / seed / grid / folder sweeps are grouped cleanly:
 *   1. Explicit `group` or sweep-like tag (`sweep*`, `grid*`, `hparam*`, `optuna*`, `ray*`)
 *   2. Dedicated nested subdirectory relative to the common root path
 *   3. Parameterized naming templates (e.g. `gpt_lr3e-4_wd0.1`, `muon-trial-001`, `exp_seed2`)
 *   4. Config-schema similarity clusters (shared config keys differing on 1–4 hyperparameters)
 */

import type { RunMeta, RunSortBy, RunSortDir } from "./types";

export interface SweepBundle {
  id: string;
  label: string;
  reason: string;
  variedKeys: string[];
  confidence: "explicit" | "likely";
  runs: RunMeta[];
}

export type RunDisplayItem =
  | { kind: "bundle"; bundle: SweepBundle }
  | { kind: "run"; run: RunMeta };

const SWEEP_KEYWORD_RE = /(?:^|[/_.-])(sweep|grid|hparam|hparams|tune|tuning|optuna|ray|trial|trials|search|scan|ablat(?:ion|ions)?|seed|seeds)(?:$|[/_.-]|\d)/i;
const SWEEP_TAG_RE = /^(sweep|grid|hparam|hparams|tune|optuna|ray|search|ablation)(?:[:/_-].*)?$/i;
const LOWER_IS_BETTER_RE = /(loss|err|error|ppl|perplexity|bpb|nll|mse|mae|rmse|kl|divergence)/i;

const IGNORED_CONFIG_KEYS = new Set([
  "name",
  "run_name",
  "run_id",
  "id",
  "exp_name",
  "experiment_name",
  "output_dir",
  "out_dir",
  "log_dir",
  "logdir",
  "save_dir",
  "checkpoint_dir",
  "ckpt_dir",
  "work_dir",
  "dir",
  "path",
  "timestamp",
  "time",
  "date",
  "start_time",
  "created_at",
  "pid",
  "host",
  "hostname",
  "node",
  "rank",
  "local_rank",
  "world_rank",
  "gpu",
  "gpu_name",
  "device",
  "cuda_visible_devices",
  "wandb_run_id",
  "loglog_run_id",
]);

/** Default sort direction for a given sort key (e.g. lowest loss first, highest accuracy/newest first). */
export function defaultSortDirForKey(sortBy: RunSortBy): RunSortDir {
  if (sortBy === "name") return "asc";
  if (sortBy === "created" || sortBy === "updated" || sortBy === "steps") return "desc";
  if (sortBy.startsWith("metric:")) {
    const metric = sortBy.slice("metric:".length);
    return LOWER_IS_BETTER_RE.test(metric) ? "asc" : "desc";
  }
  return "desc";
}

function getRunMetricValue(run: RunMeta, metric: string): number | null {
  const s = run.summary || {};
  if (metric === "$step") {
    const v = Number(run.frozen_max_step ?? run.last_step);
    return Number.isFinite(v) ? v : null;
  }
  const raw = s[metric];
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

/** Sort runs by name, recency, step count, or any summary metric (missing values always last). */
export function sortRuns(
  runs: RunMeta[],
  sortBy: RunSortBy,
  sortDir: RunSortDir,
  aliases: Record<string, string> = {}
): RunMeta[] {
  const mul = sortDir === "asc" ? 1 : -1;
  const labelOf = (r: RunMeta) => aliases[r.run_key] || r.name;

  return [...runs].sort((a, b) => {
    let cmp = 0;
    if (sortBy === "name") {
      cmp = labelOf(a).localeCompare(labelOf(b), undefined, { numeric: true, sensitivity: "base" }) * mul;
    } else if (sortBy === "created") {
      cmp = ((a.created_at || 0) - (b.created_at || 0)) * mul;
    } else if (sortBy === "updated") {
      cmp = ((a.updated_at || 0) - (b.updated_at || 0)) * mul;
    } else if (sortBy === "steps") {
      cmp = ((a.frozen_max_step ?? a.last_step ?? 0) - (b.frozen_max_step ?? b.last_step ?? 0)) * mul;
    } else if (sortBy.startsWith("metric:")) {
      const metric = sortBy.slice("metric:".length);
      const va = getRunMetricValue(a, metric);
      const vb = getRunMetricValue(b, metric);
      if (va === null && vb === null) cmp = 0;
      else if (va === null) return 1; // Always push missing metrics to the bottom
      else if (vb === null) return -1;
      else cmp = (va - vb) * mul;
    }

    if (cmp !== 0) return cmp;
    return labelOf(a).localeCompare(labelOf(b), undefined, { numeric: true, sensitivity: "base" });
  });
}

/** Flatten nested config objects into leaf `key.subkey -> JSON value` strings, skipping volatile keys. */
function flattenConfig(cfg: Record<string, any> | undefined, prefix = "", out: Map<string, string> = new Map()): Map<string, string> {
  if (!cfg || typeof cfg !== "object") return out;
  for (const [k, v] of Object.entries(cfg)) {
    const lk = k.toLowerCase();
    if (IGNORED_CONFIG_KEYS.has(lk) || lk.endsWith("_dir") || lk.endsWith("_path")) continue;
    const full = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      if (Object.keys(v).length <= 24) flattenConfig(v, full, out);
    } else if (v !== undefined) {
      out.set(full, JSON.stringify(v));
    }
  }
  return out;
}

/** Find config keys that genuinely vary across a group of runs (ordered with common hyperparams first). */
export function findVariedConfigKeys(runs: RunMeta[]): { varied: string[]; constantCount: number } {
  const flatMaps = runs.map((r) => flattenConfig(r.config));
  const keyCounts = new Map<string, Set<string>>();
  for (const m of flatMaps) {
    for (const [k, v] of m.entries()) {
      let set = keyCounts.get(k);
      if (!set) {
        set = new Set();
        keyCounts.set(k, set);
      }
      set.add(v);
    }
  }
  const varied: string[] = [];
  let constantCount = 0;
  for (const [k, vals] of keyCounts.entries()) {
    if (vals.size > 1) varied.push(k);
    else if (vals.size === 1) constantCount++;
  }
  const PRIORITY_RE = /(?:^|\.)(lr|learning_rate|wd|weight_decay|bs|batch_size|seed|warmup|dropout|beta|alpha|rank|lora|layers?|width|dim|heads?|opt|optimizer|sched)/i;
  varied.sort((a, b) => {
    const pa = PRIORITY_RE.test(a) ? 0 : 1;
    const pb = PRIORITY_RE.test(b) ? 0 : 1;
    if (pa !== pb) return pa - pb;
    return a.localeCompare(b);
  });
  return { varied, constantCount };
}

/** Split a filesystem path into normalized segments and return the parent directory relative to watched roots (or shallowest depth). */
function computeRelativeParents(runs: RunMeta[], roots: string[] = []): Map<string, string> {
  const norm = (p: string) =>
    (p || "")
      .replace(/\\/g, "/")
      .replace(/\/+$/, "")
      .split("/")
      .filter(Boolean);

  const normRoots = roots.map(norm).filter((r) => r.length > 0);
  const splitPaths = runs.map((r) => norm(r.path || ""));
  const nonEmpty = splitPaths.filter((p) => p.length > 0);
  if (nonEmpty.length < 2) return new Map();

  const out = new Map<string, string>();
  if (normRoots.length > 0) {
    for (let i = 0; i < runs.length; i++) {
      const segs = splitPaths[i];
      if (segs.length < 2) continue;
      // Match longest watched root prefix
      let bestLen = 0;
      for (const root of normRoots) {
        if (root.length <= segs.length && root.length > bestLen && root.every((s, idx) => segs[idx] === s)) {
          bestLen = root.length;
        }
      }
      if (bestLen > 0) {
        const rel = segs.slice(bestLen);
        if (rel.length >= 2) {
          out.set(runs[i].run_key, rel.slice(0, -1).join("/"));
        }
      }
    }
    if (out.size > 0) return out;
  }

  let commonLen = 0;
  const minLen = Math.min(...nonEmpty.map((p) => p.length));
  while (commonLen < minLen && nonEmpty.every((p) => p[commonLen] === nonEmpty[0][commonLen])) {
    commonLen++;
  }

  // If runs span multiple disjoint roots (commonLen === 0), only treat runs strictly deeper
  // than the shallowest run directory as nested subdirectories.
  const baseDepth = commonLen > 0 ? commonLen : Math.max(1, minLen - 1);
  for (let i = 0; i < runs.length; i++) {
    const segs = splitPaths[i];
    if (segs.length <= baseDepth + 1) continue;
    const rel = segs.slice(baseDepth, -1);
    if (rel.length >= 1) {
      out.set(runs[i].run_key, rel.join("/"));
    }
  }
  return out;
}

interface NameTemplate {
  key: string;
  label: string;
  wildcardCount: number;
  hasSweepKeyword: boolean;
  hasNamedParamSlot: boolean;
}

/**
 * Extract a structural naming template by stripping timestamps/random hex suffixes and
 * replacing numeric literals (including scientific notation like `3e-4`, `0.01`, `001`) with `*`.
 */
export function extractNameTemplate(name: string): NameTemplate | null {
  let s = name.trim();
  if (!s) return null;

  // Strip ISO / compact timestamps (e.g. 2026-12-09_14-30-22, 20261209-143022, 20261209_1430)
  s = s.replace(/(?:^|[/_.-])20\d{2}[-_]?\d{2}[-_]?\d{2}(?:[T_-]\d{2}[-_:]?\d{2}(?:[-_:]?\d{2})?)?(?=$|[/_.-])/g, "");
  // Strip trailing random hex hashes (6+ hex chars containing both letters and digits)
  s = s.replace(/[/_.-](?=[a-f0-9]*[a-f])(?=[a-f0-9]*\d)[a-f0-9]{6,}$/i, "");
  s = s.replace(/^[/_.-]+|[/_.-]+$/g, "");
  if (!s) return null;

  // Distinguish size-unit suffixes like `100m` vs `1b` (keep unit letter attached so scale models don't falsely merge!)
  const numRe = /(?<![a-zA-Z0-9])(\d+(?:\.\d+)?(?:e[+-]?\d+)?)(?![a-zA-Z0-9])|(?<=[a-zA-Z=_.-])(\d+(?:\.\d+)?(?:e[+-]?\d+)?)(?=$|[/_.,-])/gi;

  let hasNamedParamSlot = false;
  let wildcardCount = 0;
  const templ = s.replace(numRe, (_match, _g1, _g2, offset) => {
    wildcardCount++;
    // Check if preceded directly by letters (like lr3e-4 or seed0 or bs=64)
    const before = s.slice(Math.max(0, offset - 8), offset);
    if (/[a-zA-Z]{2,}[=_-]?$/.test(before)) {
      hasNamedParamSlot = true;
    }
    return "*";
  });

  // Collapse negative sign after '=' (e.g. temp=-0.5 -> temp=*) and repeated wildcards
  const cleaned = templ.replace(/=-\*/g, "=*").replace(/\*+/g, "*");
  // Require meaningful alphabetic stem (at least 2 letters outside wildcards)
  const letters = cleaned.replace(/[^a-zA-Z]/g, "");
  if (wildcardCount === 0 || letters.length < 2) return null;

  return {
    key: cleaned.toLowerCase(),
    label: cleaned,
    wildcardCount,
    hasSweepKeyword: SWEEP_KEYWORD_RE.test(cleaned),
    hasNamedParamSlot,
  };
}

function hasTemporalOrBudgetCohesion(runs: RunMeta[]): boolean {
  if (runs.length < 2) return false;
  // Check creation time clustering (median adjacent gap <= 6 hours)
  const times = runs
    .map((r) => r.created_at)
    .filter((t) => typeof t === "number" && t > 0)
    .sort((a, b) => a - b);
  if (times.length >= 2) {
    const gaps: number[] = [];
    for (let i = 1; i < times.length; i++) gaps.push(times[i] - times[i - 1]);
    gaps.sort((a, b) => a - b);
    const medianGap = gaps[gaps.length >> 1];
    if (medianGap <= 6 * 3600) return true;
  }
  // Check similar step budgets (e.g. all sweep trials ran ~1000 steps)
  const steps = runs
    .map((r) => r.frozen_max_step ?? r.last_step ?? 0)
    .filter((s) => s > 0);
  if (steps.length >= 2) {
    const mn = Math.min(...steps);
    const mx = Math.max(...steps);
    if (mn > 0 && mx / mn <= 2.5) return true;
  }
  return false;
}

/**
 * Intelligently detect probable sweeps among `runs` and organize them into
 * collapsible `SweepBundle`s + standalone runs, preserving the current sort order.
 */
export function detectSweepBundles(
  sortedRuns: RunMeta[],
  aliases: Record<string, string> = {},
  roots: string[] = []
): { items: RunDisplayItem[]; bundles: SweepBundle[] } {
  if (sortedRuns.length < 2) {
    return {
      items: sortedRuns.map((run) => ({ kind: "run", run })),
      bundles: [],
    };
  }

  const assigned = new Set<string>();
  const bundles: SweepBundle[] = [];

  const registerBundle = (
    id: string,
    label: string,
    reasonBase: string,
    confidence: "explicit" | "likely",
    members: RunMeta[]
  ) => {
    const fresh = members.filter((r) => !assigned.has(r.run_key));
    if (fresh.length < 2) return;
    for (const r of fresh) assigned.add(r.run_key);
    const { varied } = findVariedConfigKeys(fresh);
    const variedSummary =
      varied.length > 0
        ? `varies ${varied.slice(0, 3).join(", ")}${varied.length > 3 ? ` +${varied.length - 3}` : ""}`
        : "";
    const reason = [reasonBase, variedSummary].filter(Boolean).join(" · ");
    bundles.push({
      id,
      label,
      reason,
      variedKeys: varied,
      confidence,
      runs: fresh,
    });
  };

  // --- Signal 1: Explicit `group` or sweep-like tag ---
  const byGroup = new Map<string, RunMeta[]>();
  for (const r of sortedRuns) {
    const g = (r.group || "").trim();
    if (g) {
      const arr = byGroup.get(g) || [];
      arr.push(r);
      byGroup.set(g, arr);
    }
  }
  for (const [g, members] of byGroup.entries()) {
    if (members.length >= 2) {
      registerBundle(`group:${g}`, g, "group", "explicit", members);
    }
  }

  const bySweepTag = new Map<string, RunMeta[]>();
  for (const r of sortedRuns) {
    if (assigned.has(r.run_key)) continue;
    const sweepTag = (r.tags || []).find((t) => SWEEP_TAG_RE.test(t.trim()));
    if (sweepTag) {
      const key = sweepTag.trim();
      const arr = bySweepTag.get(key) || [];
      arr.push(r);
      bySweepTag.set(key, arr);
    }
  }
  for (const [tag, members] of bySweepTag.entries()) {
    if (members.length >= 2) {
      registerBundle(`tag:${tag}`, tag, "tag", "explicit", members);
    }
  }

  // --- Signal 2: Dedicated nested subdirectory relative to watched roots ---
  const relParents = computeRelativeParents(sortedRuns, roots);
  const byDir = new Map<string, RunMeta[]>();
  for (const r of sortedRuns) {
    if (assigned.has(r.run_key)) continue;
    const dir = relParents.get(r.run_key);
    if (!dir) continue;
    const arr = byDir.get(dir) || [];
    arr.push(r);
    byDir.set(dir, arr);
  }
  for (const [dir, members] of byDir.entries()) {
    // Don't trivially bundle every single run into one mega-folder unless the folder is explicitly named like a sweep
    const isAllRuns = members.length === sortedRuns.length;
    const looksLikeSweepDir = SWEEP_KEYWORD_RE.test(dir);
    if ((looksLikeSweepDir && members.length >= 2) || (!isAllRuns && members.length >= 3)) {
      registerBundle(
        `dir:${dir}`,
        dir,
        "folder",
        looksLikeSweepDir ? "explicit" : "likely",
        members
      );
    }
  }

  // --- Signal 3: Structural parameterized naming template ---
  const byTemplate = new Map<string, { tmpl: NameTemplate; members: RunMeta[] }>();
  for (const r of sortedRuns) {
    if (assigned.has(r.run_key)) continue;
    const displayName = aliases[r.run_key] || r.name;
    const tmpl = extractNameTemplate(displayName);
    if (!tmpl) continue;
    const entry = byTemplate.get(tmpl.key);
    if (entry) {
      entry.members.push(r);
    } else {
      byTemplate.set(tmpl.key, { tmpl, members: [r] });
    }
  }
  for (const [key, { tmpl, members }] of byTemplate.entries()) {
    const strongPattern = tmpl.hasSweepKeyword || tmpl.wildcardCount >= 2;
    const minNeeded = strongPattern ? 2 : 3;
    if (members.length < minNeeded) continue;

    // For weak single-number patterns (e.g. `v1`, `v2`, `v3`), verify supporting cohesion
    if (!strongPattern && !tmpl.hasNamedParamSlot && members.length < 4) {
      const { varied, constantCount } = findVariedConfigKeys(members);
      const hasConfigMatch = constantCount >= 2 && varied.length >= 1 && varied.length <= 4;
      if (!hasConfigMatch && !hasTemporalOrBudgetCohesion(members)) {
        continue;
      }
    }

    registerBundle(`pattern:${key}`, tmpl.label, "name pattern", "likely", members);
  }

  // --- Signal 4: Config-schema similarity sweep cluster ---
  const remaining = sortedRuns.filter((r) => !assigned.has(r.run_key));
  if (remaining.length >= 3) {
    const flatConfigs = new Map<string, Map<string, string>>();
    for (const r of remaining) {
      const fc = flattenConfig(r.config);
      if (fc.size >= 4) flatConfigs.set(r.run_key, fc);
    }
    const eligible = remaining.filter((r) => flatConfigs.has(r.run_key));
    if (eligible.length >= 3) {
      const adj = new Map<string, Set<string>>();
      for (const r of eligible) adj.set(r.run_key, new Set());

      for (let i = 0; i < eligible.length; i++) {
        for (let j = i + 1; j < eligible.length; j++) {
          const ra = eligible[i];
          const rb = eligible[j];
          if (ra.project !== rb.project) continue;
          const ma = flatConfigs.get(ra.run_key)!;
          const mb = flatConfigs.get(rb.run_key)!;
          let shared = 0;
          let same = 0;
          let diff = 0;
          for (const [k, va] of ma.entries()) {
            if (mb.has(k)) {
              shared++;
              if (mb.get(k) === va) same++;
              else diff++;
            }
          }
          const union = ma.size + mb.size - shared;
          const jaccard = union > 0 ? shared / union : 0;
          if (jaccard >= 0.85 && diff >= 1 && diff <= 4 && same >= 3 && same / shared >= 0.7) {
            adj.get(ra.run_key)!.add(rb.run_key);
            adj.get(rb.run_key)!.add(ra.run_key);
          }
        }
      }

      const visited = new Set<string>();
      const byKey = new Map(eligible.map((r) => [r.run_key, r]));
      let cfgIdx = 0;
      for (const r of eligible) {
        if (visited.has(r.run_key)) continue;
        const comp: RunMeta[] = [];
        const stack = [r.run_key];
        visited.add(r.run_key);
        while (stack.length) {
          const cur = stack.pop()!;
          const meta = byKey.get(cur);
          if (meta) comp.push(meta);
          for (const nxt of adj.get(cur) || []) {
            if (!visited.has(nxt)) {
              visited.add(nxt);
              stack.push(nxt);
            }
          }
        }
        if (comp.length >= 3) {
          const { varied, constantCount } = findVariedConfigKeys(comp);
          if (constantCount >= 3 && varied.length >= 1 && varied.length <= 4) {
            // Preserve the caller's sort order inside the cluster
            const orderMap = new Map(sortedRuns.map((x, idx) => [x.run_key, idx]));
            comp.sort((a, b) => (orderMap.get(a.run_key) ?? 0) - (orderMap.get(b.run_key) ?? 0));
            const label = `Sweep (${varied.slice(0, 2).join(", ")}${varied.length > 2 ? "…" : ""})`;
            registerBundle(`cfg:${++cfgIdx}:${varied.join(",")}`, label, "config sweep", "likely", comp);
          }
        }
      }
    }
  }

  // Build final ordered list: each bundle appears at the position of its first (best-sorted) member!
  const bundleByFirstKey = new Map<string, SweepBundle>();
  for (const b of bundles) {
    if (b.runs.length > 0) bundleByFirstKey.set(b.runs[0].run_key, b);
  }
  const items: RunDisplayItem[] = [];
  for (const r of sortedRuns) {
    const b = bundleByFirstKey.get(r.run_key);
    if (b) {
      items.push({ kind: "bundle", bundle: b });
    } else if (!assigned.has(r.run_key)) {
      items.push({ kind: "run", run: r });
    }
  }

  return { items, bundles };
}
