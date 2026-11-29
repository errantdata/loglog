import { useState } from "preact/hooks";
import type { PanelConfig, PanelKind, UnitFormat, XMode, YScaleMode } from "../lib/types";

interface PanelEditorModalProps {
  initial: PanelConfig | null;
  availableMetrics: string[];
  onSave: (panel: PanelConfig) => void;
  onClose: () => void;
}

const EXPRESSION_PRESETS = [
  { label: "Perplexity", expr: "exp(eval/loss)", title: "Held-Out Perplexity", unit: "auto" as UnitFormat },
  { label: "Gen Gap (eval − train)", expr: "eval/loss - train/step_loss", title: "Generalization Gap", unit: "delta" as UnitFormat },
  { label: "K Tok/s", expr: "perf/real_tokens_per_second / 1000", title: "Throughput (K tok/s)", unit: "auto" as UnitFormat },
];

export function PanelEditorModal({
  initial,
  availableMetrics,
  onSave,
  onClose,
}: PanelEditorModalProps) {
  const isNew = !initial;
  const [title, setTitle] = useState(initial?.title || "");
  const [subtitle, setSubtitle] = useState(initial?.subtitle || "");
  const [kind, setKind] = useState<PanelKind>(initial?.kind || "line");
  const [metrics, setMetrics] = useState<string[]>(initial?.metrics || (availableMetrics[0] ? [availableMetrics[0]] : []));
  const [expression, setExpression] = useState(initial?.expression || "exp(eval/loss)");
  const [colSpan, setColSpan] = useState<4 | 6 | 12>(initial?.colSpan || 6);
  const [height, setHeight] = useState(initial?.height || 260);
  const [yScale, setYScale] = useState<YScaleMode>(initial?.yScale || "inherit");
  const [xModeOverride, setXModeOverride] = useState<XMode | "inherit">(initial?.xModeOverride || "inherit");
  const [xScaleOverride, setXScaleOverride] = useState<"inherit" | "linear" | "log">(initial?.xScaleOverride || "inherit");
  const [unit, setUnit] = useState<UnitFormat>(initial?.unit || "auto");
  const [yMin, setYMin] = useState(initial?.yMin != null ? String(initial.yMin) : "");
  const [yMax, setYMax] = useState(initial?.yMax != null ? String(initial.yMax) : "");
  const [zeroLine, setZeroLine] = useState(Boolean(initial?.zeroLine));
  const [metricQuery, setMetricQuery] = useState("");

  const toggleMetric = (m: string) => {
    if (kind === "delta") {
      setMetrics([m]);
      if (!title || availableMetrics.includes(title)) setTitle(`Δ ${m}`);
      return;
    }
    setMetrics((prev) =>
      prev.includes(m) ? prev.filter((x) => x !== m) : [...prev, m]
    );
  };

  const filteredMetrics = availableMetrics.filter((m) =>
    m.toLowerCase().includes(metricQuery.toLowerCase())
  );

  const handleSubmit = () => {
    const fallbackTitle =
      kind === "expression"
        ? expression
        : kind === "delta"
          ? `Δ ${metrics[0] || "Metric"}`
          : metrics.join(" + ") || "Custom Panel";
    onSave({
      id: initial?.id || `p-${Date.now().toString(36)}`,
      title: title.trim() || fallbackTitle,
      subtitle: subtitle.trim() || undefined,
      kind,
      metrics: kind === "expression" ? [] : metrics,
      expression: kind === "expression" ? expression.trim() : undefined,
      colSpan,
      height: Math.max(160, Math.min(700, Number(height) || 260)),
      yScale,
      xModeOverride,
      xScaleOverride,
      unit,
      yMin: yMin.trim() !== "" && Number.isFinite(Number(yMin)) ? Number(yMin) : null,
      yMax: yMax.trim() !== "" && Number.isFinite(Number(yMax)) ? Number(yMax) : null,
      zeroLine,
    });
  };

  return (
    <div class="modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div class="modal">
        <div class="modal-head">
          <span>{isNew ? "Add Custom Chart Panel" : "Customize Chart Panel"}</span>
          <button class="btn icon" onClick={onClose}>×</button>
        </div>

        <div class="modal-body">
          <div class="field-row">
            <div class="field">
              <label class="field-label">Panel Type</label>
              <select class="select" value={kind} onChange={(e) => setKind((e.target as HTMLSelectElement).value as PanelKind)}>
                <option value="line">Scalar Line (1+ metrics)</option>
                <option value="delta">Matched-X Delta (run − baseline)</option>
                <option value="expression">Derived Math Expression</option>
              </select>
            </div>
            <div class="field">
              <label class="field-label">Title</label>
              <input
                class="input"
                placeholder="Auto from metric"
                value={title}
                onInput={(e) => setTitle((e.target as HTMLInputElement).value)}
              />
            </div>
          </div>

          <div class="field">
            <label class="field-label">Subtitle (optional)</label>
            <input
              class="input"
              placeholder="e.g. 4K packed · lower is better"
              value={subtitle}
              onInput={(e) => setSubtitle((e.target as HTMLInputElement).value)}
            />
          </div>

          {kind === "expression" ? (
            <div class="field">
              <label class="field-label">Formula (supports +, -, *, /, ^, exp, log, log10, sqrt, abs)</label>
              <input
                class="input"
                style={{ fontFamily: "var(--mono)" }}
                value={expression}
                onInput={(e) => setExpression((e.target as HTMLInputElement).value)}
              />
              <div class="chip-list" style={{ marginTop: "6px" }}>
                {EXPRESSION_PRESETS.map((p) => (
                  <button
                    key={p.label}
                    class="chip"
                    onClick={() => {
                      setExpression(p.expr);
                      if (!title) setTitle(p.title);
                      setUnit(p.unit);
                    }}
                  >
                    {p.label}: {p.expr}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div class="field">
              <label class="field-label">
                {kind === "delta" ? "Select Metric to Compare vs Baseline" : "Select Metric(s) — multi-select overlays on one panel"}
              </label>
              <input
                class="input"
                placeholder="Filter metrics..."
                value={metricQuery}
                onInput={(e) => setMetricQuery((e.target as HTMLInputElement).value)}
              />
              <div class="chip-list" style={{ maxHeight: "150px", overflowY: "auto", marginTop: "6px" }}>
                {filteredMetrics.map((m) => (
                  <button
                    key={m}
                    class={`chip ${metrics.includes(m) ? "selected" : ""}`}
                    onClick={() => toggleMetric(m)}
                  >
                    {m}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div class="field-row">
            <div class="field">
              <label class="field-label">Width</label>
              <select class="select" value={String(colSpan)} onChange={(e) => setColSpan(Number((e.target as HTMLSelectElement).value) as 4 | 6 | 12)}>
                <option value="12">Full width (12 cols)</option>
                <option value="6">Half width (6 cols)</option>
                <option value="4">Third width (4 cols)</option>
              </select>
            </div>
            <div class="field">
              <label class="field-label">Height (px): {height}</label>
              <input
                type="range"
                min="180"
                max="560"
                step="10"
                value={height}
                onInput={(e) => setHeight(Number((e.target as HTMLInputElement).value))}
              />
            </div>
            <div class="field">
              <label class="field-label">Unit Format</label>
              <select class="select" value={unit} onChange={(e) => setUnit((e.target as HTMLSelectElement).value as UnitFormat)}>
                <option value="auto">Auto</option>
                <option value="nats">Loss / Nats (.4f)</option>
                <option value="pct">Percentage (%)</option>
                <option value="kps">Throughput (K/s)</option>
                <option value="delta">Signed Delta (+/-)</option>
                <option value="raw">Raw number</option>
              </select>
            </div>
          </div>

          <div class="field-row">
            <div class="field">
              <label class="field-label">Y Scale</label>
              <select class="select" value={yScale} onChange={(e) => setYScale((e.target as HTMLSelectElement).value as YScaleMode)}>
                <option value="inherit">Inherit Global Y-Log</option>
                <option value="linear">Force Linear</option>
                <option value="log">Force Log-10</option>
              </select>
            </div>
            <div class="field">
              <label class="field-label">X Axis Override</label>
              <select class="select" value={xModeOverride} onChange={(e) => setXModeOverride((e.target as HTMLSelectElement).value as XMode | "inherit")}>
                <option value="inherit">Inherit Global X</option>
                <option value="step">Force Step</option>
                <option value="tokens">Force Tokens</option>
                <option value="wall">Force Wall Hours</option>
                <option value="metric">Force X Metric</option>
              </select>
            </div>
            <div class="field">
              <label class="field-label">X Scale Override</label>
              <select class="select" value={xScaleOverride} onChange={(e) => setXScaleOverride((e.target as HTMLSelectElement).value as "inherit" | "linear" | "log")}>
                <option value="inherit">Inherit Global X-Log</option>
                <option value="linear">Force Linear-X</option>
                <option value="log">Force Log-X</option>
              </select>
            </div>
          </div>

          <div class="field-row">
            <div class="field">
              <label class="field-label">Y Min Clamp (blank = auto)</label>
              <input class="input" type="number" step="any" value={yMin} onInput={(e) => setYMin((e.target as HTMLInputElement).value)} />
            </div>
            <div class="field">
              <label class="field-label">Y Max Clamp (blank = auto)</label>
              <input class="input" type="number" step="any" value={yMax} onInput={(e) => setYMax((e.target as HTMLInputElement).value)} />
            </div>
            <div class="field" style={{ justifyContent: "flex-end" }}>
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", cursor: "pointer", paddingBottom: "6px" }}>
                <input type="checkbox" checked={zeroLine} onChange={(e) => setZeroLine((e.target as HTMLInputElement).checked)} />
                <span>Show y = 0 reference line</span>
              </label>
            </div>
          </div>
        </div>

        <div class="modal-foot">
          <button class="btn" onClick={onClose}>Cancel</button>
          <button
            class="btn primary"
            disabled={kind !== "expression" && metrics.length === 0}
            onClick={handleSubmit}
          >
            {isNew ? "Add Panel" : "Save Changes"}
          </button>
        </div>
      </div>
    </div>
  );
}
