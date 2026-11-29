import { inferUnitForMetric } from "./math";
import type { DashboardViewConfig, KpiSlot, PanelConfig, RunMeta } from "./types";

export function detectBestTokenMetric(metrics: string[], runs: RunMeta[]): string | null {
  // Prefer user-defined step metrics from define_metric() first
  for (const r of runs) {
    for (const def of r.metric_defs || []) {
      if (def.step_metric && metrics.includes(def.step_metric)) {
        return def.step_metric;
      }
    }
  }
  const preferred = [
    "progress/tokens_billions",
    "cumulative_tokens",
    "tokens",
    "train/tokens",
    "train/cumulative_tokens",
  ];
  for (const p of preferred) {
    if (metrics.includes(p)) return p;
  }
  return metrics.find((m) => m.toLowerCase().includes("token")) || null;
}

export function buildDefaultKpiSlots(metrics: string[]): KpiSlot[] {
  const mset = new Set(metrics);
  const pick = (...cands: string[]) => cands.find((c) => mset.has(c));

  const slots: KpiSlot[] = [];
  const evalLoss = pick("eval/loss", "val/loss", "eval_loss", "loss/eval");
  const evalAcc = pick("eval/accuracy", "eval/acc", "val/accuracy");
  const tps = pick("perf/real_tokens_per_second", "perf/tokens_per_second", "perf/gpu_tok_per_s", "tokens_per_second");
  const gpu = pick("sys/gpu_util_pct", "gpu/util_pct", "sys/cpu");
  const trainLoss = pick("train/step_loss", "train/loss_step", "train/loss", "loss");
  const progress = pick("progress/pct_complete");

  if (evalLoss) slots.push({ id: "kpi-eval-loss", label: "EVAL LOSS", metric: evalLoss, format: "nats" });
  if (evalAcc) slots.push({ id: "kpi-eval-acc", label: "EVAL ACC", metric: evalAcc, format: "pct" });
  if (tps) slots.push({ id: "kpi-tps", label: "THROUGHPUT", metric: tps, format: "kps" });
  slots.push({ id: "kpi-step", label: "STEP", metric: "$step", format: "raw" });
  if (gpu) slots.push({ id: "kpi-gpu", label: gpu.includes("cpu") ? "CPU" : "GPU UTIL", metric: gpu, format: "pct" });
  if (progress) {
    slots.push({ id: "kpi-prog", label: "PROGRESS", metric: progress, format: "pct" });
  } else if (trainLoss && !evalLoss) {
    slots.push({ id: "kpi-train-loss", label: "TRAIN LOSS", metric: trainLoss, format: "nats" });
  } else if (trainLoss) {
    slots.push({ id: "kpi-train-loss", label: "TRAIN LOSS", metric: trainLoss, format: "nats" });
  }

  // Fill up to 6 slots with other interesting metrics if sparse
  for (const m of metrics) {
    if (slots.length >= 6) break;
    if (slots.some((s) => s.metric === m)) continue;
    slots.push({
      id: `kpi-${m}`,
      label: m.split("/").pop()!.toUpperCase().slice(0, 14),
      metric: m,
      format: inferUnitForMetric(m),
    });
  }

  return slots.slice(0, 6);
}

export function buildSmartDefaultPanels(metrics: string[]): PanelConfig[] {
  const mset = new Set(metrics);
  const pick = (...cands: string[]) => cands.find((c) => mset.has(c));

  const evalLoss = pick("eval/loss", "val/loss", "eval_loss", "loss/eval");
  const evalAcc = pick("eval/accuracy", "eval/acc", "val/accuracy");
  const trainLoss = pick("train/step_loss", "train/loss_step", "train/loss", "loss");

  const panels: PanelConfig[] = [];
  let idx = 0;
  const nextId = () => `p-${++idx}`;

  if (evalLoss) {
    panels.push({
      id: nextId(),
      title: "Held-Out Eval Loss",
      subtitle: "Primary scaling trajectory · drag to zoom, double-click to reset",
      kind: "line",
      metrics: [evalLoss],
      colSpan: 12,
      height: 310,
      yScale: "inherit",
      unit: "nats",
    });
  }

  if (evalAcc && evalLoss) {
    panels.push({
      id: nextId(),
      title: "Held-Out Eval Accuracy",
      subtitle: "Higher is better",
      kind: "line",
      metrics: [evalAcc],
      colSpan: 6,
      height: 255,
      yScale: "linear",
      unit: "pct",
    });
    panels.push({
      id: nextId(),
      title: "Matched-X Eval Loss Delta (Δ)",
      subtitle: "run − baseline (linearly interpolated) · below 0 = lower loss than baseline",
      kind: "delta",
      metrics: [evalLoss],
      colSpan: 6,
      height: 255,
      yScale: "linear",
      unit: "delta",
      zeroLine: true,
    });
  } else if (evalLoss) {
    panels.push({
      id: nextId(),
      title: "Matched-X Eval Loss Delta (Δ)",
      subtitle: "run − baseline · below 0 = lower loss than baseline",
      kind: "delta",
      metrics: [evalLoss],
      colSpan: 12,
      height: 255,
      yScale: "linear",
      unit: "delta",
      zeroLine: true,
    });
  }

  if (trainLoss) {
    panels.push({
      id: nextId(),
      title: "Train Step Loss",
      subtitle: "Use Smooth slider above for denoised trajectory",
      kind: "line",
      metrics: [trainLoss],
      colSpan: 12,
      height: 240,
      yScale: "inherit",
      unit: "nats",
    });
  }

  if (panels.length === 0) {
    for (const m of metrics.slice(0, 6)) {
      panels.push({
        id: nextId(),
        title: m,
        kind: "line",
        metrics: [m],
        colSpan: metrics.length > 1 ? 6 : 12,
        height: 250,
        yScale: m.toLowerCase().includes("loss") ? "inherit" : "linear",
        unit: inferUnitForMetric(m),
      });
    }
  }

  return panels;
}

export function buildDefaultViewConfig(runs: RunMeta[], metrics: string[]): DashboardViewConfig {
  const tokenMetric = detectBestTokenMetric(metrics, runs);
  return {
    xMode: tokenMetric ? "tokens" : "step",
    xMetric: tokenMetric,
    tokPerStep: null,
    totalSteps: null,
    logX: true,
    logY: true,
    smoothAlpha: 0,
    showRawGhost: true,
    baselineRunKey: runs[0]?.run_key ?? null,
    hiddenRuns: [],
    runAliases: {},
    runColors: {},
    compactKpis: false,
    kpiSlots: buildDefaultKpiSlots(metrics),
    panels: buildSmartDefaultPanels(metrics),
    theme: "dark",
  };
}
