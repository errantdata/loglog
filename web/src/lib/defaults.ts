import { inferUnitForMetric } from "./math";
import type { DashboardViewConfig, KpiSlot, PanelConfig, RunMeta } from "./types";

export function detectBestTokenMetric(metrics: string[], runs: RunMeta[]): string | null {
  for (const r of runs) {
    for (const def of r.metric_defs || []) {
      if (def.step_metric && metrics.includes(def.step_metric)) {
        return def.step_metric;
      }
    }
  }
  const preferred = [
    "cumulative_tokens",
    "train/cumulative_tokens",
    "tokens",
    "train/tokens",
    "progress/tokens_billions",
  ];
  for (const p of preferred) {
    if (metrics.includes(p)) return p;
  }
  return metrics.find((m) => m.toLowerCase().includes("token") && !m.toLowerCase().includes("per_sec")) || null;
}

export function buildDefaultKpiSlots(metrics: string[]): KpiSlot[] {
  const mset = new Set(metrics);
  const pick = (...cands: string[]) => cands.find((c) => mset.has(c));

  const slots: KpiSlot[] = [];
  const add = (id: string, label: string, metric: string | undefined, format?: KpiSlot["format"]) => {
    if (!metric || slots.some((s) => s.metric === metric)) return;
    slots.push({ id, label, metric, format: format || inferUnitForMetric(metric) });
  };

  add("kpi-eval-loss", "EVAL LOSS", pick("eval/loss", "val/loss", "val_fast/loss", "eval_loss", "loss/eval"), "nats");
  add(
    "kpi-eval-acc",
    "EVAL ACC",
    pick("eval/accuracy", "eval/macro_acc", "eval/micro_acc", "val_fast/macro_acc", "eval/acc", "val/accuracy"),
    "pct"
  );
  add("kpi-train-loss", "TRAIN LOSS", pick("train/loss_ema", "train/step_loss", "train/loss_step", "train/loss", "loss"), "nats");
  add(
    "kpi-tps",
    "THROUGHPUT",
    pick("perf/real_tokens_per_second", "perf/tokens_per_second", "perf/gpu_tok_per_s", "tokens_per_second", "train/examples_per_sec"),
    pick("perf/real_tokens_per_second", "perf/tokens_per_second", "perf/gpu_tok_per_s", "tokens_per_second") ? "kps" : "auto"
  );
  add("kpi-step", "STEP", "$step", "raw");
  add("kpi-gpu", "GPU UTIL", pick("sys/gpu_util_pct", "gpu/util_pct"), "pct");
  add("kpi-lr", "LR", pick("train/lr", "lr", "opt/lr"), "auto");
  add("kpi-epoch", "EPOCH", pick("train/epoch", "epoch"), "auto");
  add("kpi-prog", "PROGRESS", pick("progress/pct_complete"), "pct");

  for (const m of metrics) {
    if (slots.length >= 6) break;
    add(`kpi-${m}`, m.split("/").pop()!.toUpperCase().slice(0, 14), m);
  }

  return slots.slice(0, 6);
}

export function buildSmartDefaultPanels(metrics: string[], runCount = 2): PanelConfig[] {
  const mset = new Set(metrics);
  const pick = (...cands: string[]) => cands.find((c) => mset.has(c));

  const evalLoss = pick("eval/loss", "val/loss", "val_fast/loss", "eval_loss", "loss/eval");
  const evalAcc = pick("eval/accuracy", "eval/macro_acc", "val_fast/macro_acc", "eval/acc", "val/accuracy");
  const evalMicro = pick("eval/micro_acc", "val_fast/micro_acc");
  const trainLoss = pick("train/step_loss", "train/loss_step", "train/loss", "loss");
  const trainLossEma = pick("train/loss_ema");
  const lr = pick("train/lr", "lr", "opt/lr");
  const gradNorm = pick("train/grad_norm", "grad_norm");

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

  if (evalAcc && evalLoss && runCount >= 2) {
    panels.push({
      id: nextId(),
      title: "Held-Out Eval Accuracy",
      subtitle: "Higher is better",
      kind: "line",
      metrics: [evalAcc],
      colSpan: 6,
      height: 260,
      yScale: "linear",
      unit: "pct",
    });
    panels.push({
      id: nextId(),
      title: "Matched-X Eval Loss Delta (Δ)",
      subtitle: "run − baseline (interpolated) · below 0 = lower loss than baseline",
      kind: "delta",
      metrics: [evalLoss],
      colSpan: 6,
      height: 260,
      yScale: "linear",
      unit: "delta",
      zeroLine: true,
    });
  } else if (evalLoss && runCount >= 2) {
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
  } else if (evalAcc) {
    // Rich eval overview for single-run or non-loss tasks (e.g. turnframe router)
    const evalOverlay = [evalAcc];
    if (evalMicro && evalMicro !== evalAcc) evalOverlay.push(evalMicro);
    const valFastAcc = pick("val_fast/macro_acc");
    if (valFastAcc && !evalOverlay.includes(valFastAcc)) evalOverlay.push(valFastAcc);
    panels.push({
      id: nextId(),
      title: "Evaluation Accuracy",
      kind: "line",
      metrics: evalOverlay,
      colSpan: 12,
      height: 290,
      yScale: "linear",
      unit: "pct",
    });
  }

  if (trainLoss) {
    const trainMetrics = [trainLoss];
    if (trainLossEma && trainLossEma !== trainLoss) trainMetrics.push(trainLossEma);
    panels.push({
      id: nextId(),
      title: "Train Loss",
      kind: "line",
      metrics: trainMetrics,
      colSpan: lr || gradNorm ? 6 : 12,
      height: 255,
      yScale: "inherit",
      unit: "nats",
    });
  }

  if (lr) {
    panels.push({
      id: nextId(),
      title: "Learning Rate",
      kind: "line",
      metrics: [lr],
      colSpan: 6,
      height: 255,
      yScale: "linear",
      unit: "auto",
    });
  }

  if (gradNorm && panels.length < 4) {
    panels.push({
      id: nextId(),
      title: "Gradient Norm",
      kind: "line",
      metrics: [gradNorm],
      colSpan: 6,
      height: 240,
      yScale: "linear",
      unit: "auto",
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
  const hasEvalLoss = metrics.some((m) => m === "eval/loss" || m === "val/loss");
  return {
    xMode: tokenMetric ? "tokens" : "step",
    xMetric: tokenMetric,
    tokPerStep: null,
    totalSteps: null,
    logX: Boolean(tokenMetric || hasEvalLoss),
    logY: Boolean(hasEvalLoss),
    smoothAlpha: 0,
    showRawGhost: true,
    baselineRunKey: runs[0]?.run_key ?? null,
    hiddenRuns: [],
    deselectedRunsDisplay: "hide",
    runSortBy: "updated",
    runSortDir: "desc",
    bundleSweeps: true,
    runAliases: {},
    runColors: {},
    compactKpis: false,
    kpiSlots: buildDefaultKpiSlots(metrics),
    panels: buildSmartDefaultPanels(metrics, runs.length),
    theme: "dark",
  };
}
