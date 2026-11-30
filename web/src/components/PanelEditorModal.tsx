import { useMemo, useState } from "preact/hooks";
import { inferUnitForMetric } from "../lib/math";
import type { PanelConfig, PanelKind, UnitFormat, XMode, YScaleMode } from "../lib/types";

interface PanelEditorModalProps {
  initial: PanelConfig | null;
  availableMetrics: string[];
  globalSmooth: number;
  globalLogX: boolean;
  globalLogY: boolean;
  globalXMode: XMode;
  globalXMetric: string | null;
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
  globalSmooth,
  globalLogX,
  globalLogY,
  globalXMode,
  globalXMetric,
  onSave,
  onClose,
}: PanelEditorModalProps) {
  const isNew = !initial;
  const [title, setTitle] = useState(initial?.title || "");
  const [subtitle, setSubtitle] = useState(initial?.subtitle || "");
  const [kind, setKind] = useState<PanelKind>(initial?.kind || "line");
  const [metrics, setMetrics] = useState<string[]>(initial?.metrics || []);
  const [expression, setExpression] = useState(initial?.expression || "exp(eval/loss)");
  const [colSpan, setColSpan] = useState<4 | 6 | 12>(initial?.colSpan || 6);
  const [height, setHeight] = useState(initial?.height || 260);
  const [yScale, setYScale] = useState<YScaleMode>(initial?.yScale || "inherit");
  const [xModeOverride, setXModeOverride] = useState<XMode | "inherit">(initial?.xModeOverride || "inherit");
  const [xMetricOverride, setXMetricOverride] = useState<string>(initial?.xMetricOverride || globalXMetric || "");
  const [xScaleOverride, setXScaleOverride] = useState<"inherit" | "linear" | "log">(initial?.xScaleOverride || "inherit");
  const [unit, setUnit] = useState<UnitFormat>(initial?.unit || "auto");
  const [yMin, setYMin] = useState(initial?.yMin != null ? String(initial.yMin) : "");
  const [yMax, setYMax] = useState(initial?.yMax != null ? String(initial.yMax) : "");
  const [zeroLine, setZeroLine] = useState(Boolean(initial?.zeroLine));
  const [inheritSmooth, setInheritSmooth] = useState(initial?.smoothOverride == null);
  const [panelSmooth, setPanelSmooth] = useState<number>(initial?.smoothOverride ?? globalSmooth);
  const [showRawGhost, setShowRawGhost] = useState<boolean>(initial?.showRawGhost ?? true);

  const [yQuery, setYQuery] = useState("");
  const [xQuery, setXQuery] = useState("");

  const toggleYMetric = (m: string) => {
    if (kind === "delta") {
      setMetrics([m]);
      setUnit("delta");
      setYScale("linear");
      setZeroLine(true);
      return;
    }
    setMetrics((prev) => {
      const next = prev.includes(m) ? prev.filter((x) => x !== m) : [...prev, m];
      if (next.length === 1 && unit === "auto") {
        setUnit(inferUnitForMetric(next[0]));
      }
      return next;
    });
  };

  const groupedYMetrics = useMemo(() => {
    const q = yQuery.trim().toLowerCase();
    const list = availableMetrics.filter((m) => !q || m.toLowerCase().includes(q));
    const groups = new Map<string, string[]>();
    for (const m of list) {
      const pfx = m.includes("/") ? m.split("/")[0] : "other";
      const arr = groups.get(pfx) || [];
      arr.push(m);
      groups.set(pfx, arr);
    }
    return Array.from(groups.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [availableMetrics, yQuery]);

  const filteredXMetrics = useMemo(() => {
    const q = xQuery.trim().toLowerCase();
    return availableMetrics.filter((m) => !q || m.toLowerCase().includes(q));
  }, [availableMetrics, xQuery]);

  const handleSubmit = () => {
    const fallbackTitle =
      kind === "expression"
        ? expression
        : kind === "delta"
          ? `Δ ${metrics[0] || "Metric"}`
          : metrics.length === 1
            ? metrics[0]
            : metrics.slice(0, 2).join(" & ") + (metrics.length > 2 ? ` (+${metrics.length - 2})` : "");
    onSave({
      id: initial?.id || `p-${Date.now().toString(36)}`,
      title: title.trim() || fallbackTitle || "Custom Panel",
      subtitle: subtitle.trim() || undefined,
      kind,
      metrics: kind === "expression" ? [] : metrics,
      expression: kind === "expression" ? expression.trim() : undefined,
      colSpan,
      height: Math.max(160, Math.min(700, Number(height) || 260)),
      yScale: kind === "delta" ? "linear" : yScale,
      xModeOverride,
      xMetricOverride: xModeOverride === "metric" ? xMetricOverride || null : null,
      xScaleOverride,
      unit,
      yMin: yMin.trim() !== "" && Number.isFinite(Number(yMin)) ? Number(yMin) : null,
      yMax: yMax.trim() !== "" && Number.isFinite(Number(yMax)) ? Number(yMax) : null,
      zeroLine: kind === "delta" ? true : zeroLine,
      smoothOverride: inheritSmooth ? null : panelSmooth,
      showRawGhost,
    });
  };

  const canSubmit =
    kind === "expression"
      ? expression.trim().length > 0
      : metrics.length > 0 && (xModeOverride !== "metric" || Boolean(xMetricOverride));

  return (
    <div class="modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div class="modal">
        <div class="modal-head">
          <span>{isNew ? "Add Chart Panel" : `Edit Panel — ${initial.title}`}</span>
          <button class="btn icon" onClick={onClose}>×</button>
        </div>

        <div class="modal-body">
          {/* Panel Kind & Labels */}
          <div class="field">
            <label class="field-label">Chart Mode</label>
            <div class="pill-group full">
              <button class={`btn ${kind === "line" ? "active" : ""}`} onClick={() => setKind("line")}>
                Scalar Line (1+ Y metrics)
              </button>
              <button class={`btn ${kind === "delta" ? "active" : ""}`} onClick={() => setKind("delta")}>
                Matched-X Δ (run − baseline)
              </button>
              <button class={`btn ${kind === "expression" ? "active" : ""}`} onClick={() => setKind("expression")}>
                Math Formula
              </button>
            </div>
          </div>

          <div class="field-row">
            <div class="field">
              <label class="field-label">Panel Title (optional)</label>
              <input
                class="input"
                placeholder="Auto-named from Y-axis metric"
                value={title}
                onInput={(e) => setTitle((e.target as HTMLInputElement).value)}
              />
            </div>
            <div class="field">
              <label class="field-label">Subtitle (optional)</label>
              <input
                class="input"
                placeholder="e.g. Lower is better"
                value={subtitle}
                onInput={(e) => setSubtitle((e.target as HTMLInputElement).value)}
              />
            </div>
          </div>

          {/* ========================================================== */}
          {/* SECTION 1: Y-AXIS                                          */}
          {/* ========================================================== */}
          <div class="axis-box">
            <div class="axis-box-title">
              <span style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <span class="axis-tag">Y-AXIS</span>
                <span>Vertical Values &amp; Scale</span>
              </span>
              <div class="pill-group">
                <button
                  class={`btn xs ${yScale === "inherit" ? "active" : ""}`}
                  disabled={kind === "delta"}
                  onClick={() => setYScale("inherit")}
                >
                  Global ({globalLogY ? "Log" : "Lin"})
                </button>
                <button
                  class={`btn xs ${yScale === "linear" || kind === "delta" ? "active" : ""}`}
                  onClick={() => setYScale("linear")}
                >
                  Linear
                </button>
                <button
                  class={`btn xs ${yScale === "log" && kind !== "delta" ? "active" : ""}`}
                  disabled={kind === "delta"}
                  onClick={() => setYScale("log")}
                >
                  Log-10
                </button>
              </div>
            </div>

            {kind === "expression" ? (
              <div class="field">
                <label class="field-label">Y-Axis Formula (supports +, -, *, /, ^, exp, log, log10, sqrt, abs)</label>
                <input
                  class="input"
                  style={{ fontFamily: "var(--mono)" }}
                  value={expression}
                  onInput={(e) => setExpression((e.target as HTMLInputElement).value)}
                />
                <div class="chip-list" style={{ marginTop: "4px" }}>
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
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <label class="field-label">
                    {kind === "delta"
                      ? "Selected Y-Axis Metric (pick 1)"
                      : `Selected Y-Axis Metrics (${metrics.length}) — click below to toggle`}
                  </label>
                  {metrics.length > 0 && (
                    <button class="btn xs" onClick={() => setMetrics([])}>Clear Y</button>
                  )}
                </div>

                {metrics.length > 0 ? (
                  <div class="chip-list">
                    {metrics.map((m) => (
                      <span key={m} class="chip selected" onClick={() => toggleYMetric(m)} title="Click to remove">
                        {m} <b>×</b>
                      </span>
                    ))}
                  </div>
                ) : (
                  <div class="panel-sub" style={{ color: "var(--warning)" }}>
                    Pick at least one metric below for the Y-axis.
                  </div>
                )}

                <input
                  class="input"
                  placeholder="Search Y-axis metrics (e.g. eval/macro_acc, train/loss, val_fast)..."
                  value={yQuery}
                  onInput={(e) => setYQuery((e.target as HTMLInputElement).value)}
                />

                <div style={{ maxHeight: "170px", overflowY: "auto", display: "flex", flexDirection: "column", gap: "8px", paddingRight: "4px" }}>
                  {groupedYMetrics.map(([pfx, list]) => (
                    <div key={pfx}>
                      <div class="panel-sub" style={{ marginBottom: "4px", fontWeight: 700 }}>{pfx}/* ({list.length})</div>
                      <div class="chip-list">
                        {list.map((m) => (
                          <button
                            key={m}
                            class={`chip ${metrics.includes(m) ? "selected" : ""}`}
                            onClick={() => toggleYMetric(m)}
                          >
                            {m.includes("/") ? m.slice(pfx.length + 1) : m}
                          </button>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div class="field-row">
              <div class="field">
                <label class="field-label">Y Unit Format</label>
                <select class="select" value={unit} onChange={(e) => setUnit((e.target as HTMLSelectElement).value as UnitFormat)}>
                  <option value="auto">Auto</option>
                  <option value="nats">Loss / Nats (.4f)</option>
                  <option value="pct">Percentage (%)</option>
                  <option value="kps">Throughput (K/s)</option>
                  <option value="delta">Signed Delta (+/-)</option>
                  <option value="raw">Raw number</option>
                </select>
              </div>
              <div class="field">
                <label class="field-label">Y Min (blank = auto)</label>
                <input class="input" type="number" step="any" value={yMin} onInput={(e) => setYMin((e.target as HTMLInputElement).value)} />
              </div>
              <div class="field">
                <label class="field-label">Y Max (blank = auto)</label>
                <input class="input" type="number" step="any" value={yMax} onInput={(e) => setYMax((e.target as HTMLInputElement).value)} />
              </div>
            </div>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", cursor: "pointer", fontSize: "12px" }}>
              <input type="checkbox" checked={zeroLine || kind === "delta"} disabled={kind === "delta"} onChange={(e) => setZeroLine((e.target as HTMLInputElement).checked)} />
              <span>Draw horizontal y = 0 reference line</span>
            </label>
          </div>

          {/* ========================================================== */}
          {/* SECTION 2: X-AXIS                                          */}
          {/* ========================================================== */}
          <div class="axis-box">
            <div class="axis-box-title">
              <span style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <span class="axis-tag x">X-AXIS</span>
                <span>Horizontal Axis &amp; Scale</span>
              </span>
              <div class="pill-group">
                <button
                  class={`btn xs ${xScaleOverride === "inherit" ? "active" : ""}`}
                  onClick={() => setXScaleOverride("inherit")}
                >
                  Global ({globalLogX ? "Log" : "Lin"})
                </button>
                <button
                  class={`btn xs ${xScaleOverride === "linear" ? "active" : ""}`}
                  onClick={() => setXScaleOverride("linear")}
                >
                  Linear
                </button>
                <button
                  class={`btn xs ${xScaleOverride === "log" ? "active" : ""}`}
                  onClick={() => setXScaleOverride("log")}
                >
                  Log-10
                </button>
              </div>
            </div>

            <div class="pill-group full">
              <button class={`btn sm ${xModeOverride === "inherit" ? "active" : ""}`} onClick={() => setXModeOverride("inherit")}>
                Global ({globalXMode === "metric" && globalXMetric ? globalXMetric : globalXMode})
              </button>
              <button class={`btn sm ${xModeOverride === "step" ? "active" : ""}`} onClick={() => setXModeOverride("step")}>
                Step
              </button>
              <button class={`btn sm ${xModeOverride === "tokens" ? "active" : ""}`} onClick={() => setXModeOverride("tokens")}>
                Tokens
              </button>
              <button class={`btn sm ${xModeOverride === "wall" ? "active" : ""}`} onClick={() => setXModeOverride("wall")}>
                Wall Hours
              </button>
              <button class={`btn sm ${xModeOverride === "metric" ? "active" : ""}`} onClick={() => setXModeOverride("metric")}>
                Specific Metric
              </button>
            </div>

            {xModeOverride === "metric" && (
              <div class="field">
                <label class="field-label">
                  Choose X-Axis Metric {xMetricOverride ? `— selected: ${xMetricOverride}` : "(required)"}
                </label>
                <input
                  class="input"
                  placeholder="Search X-axis metric (e.g. train/epoch, train/questions_seen, tokens)..."
                  value={xQuery}
                  onInput={(e) => setXQuery((e.target as HTMLInputElement).value)}
                />
                <div class="chip-list" style={{ maxHeight: "110px", overflowY: "auto" }}>
                  {filteredXMetrics.map((m) => (
                    <button
                      key={m}
                      class={`chip ${xMetricOverride === m ? "selected" : ""}`}
                      onClick={() => setXMetricOverride(m)}
                    >
                      {m}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* ========================================================== */}
          {/* SECTION 3: PER-PANEL SMOOTHING & LAYOUT                    */}
          {/* ========================================================== */}
          <div class="axis-box">
            <div class="axis-box-title">
              <span>Per-Panel Smoothing &amp; Size</span>
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontWeight: 400, fontSize: "12px", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={inheritSmooth}
                  onChange={(e) => setInheritSmooth((e.target as HTMLInputElement).checked)}
                />
                <span>Inherit Global Smooth ({globalSmooth.toFixed(2)})</span>
              </label>
            </div>

            {!inheritSmooth && (
              <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                <label class="slider-wrap full">
                  <span>Panel EMA Smooth</span>
                  <input
                    type="range"
                    min="0"
                    max="0.95"
                    step="0.05"
                    value={panelSmooth}
                    onInput={(e) => setPanelSmooth(parseFloat((e.target as HTMLInputElement).value))}
                  />
                  <span>{panelSmooth.toFixed(2)}</span>
                </label>
                <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "12px", whiteSpace: "nowrap", cursor: "pointer" }}>
                  <input type="checkbox" checked={showRawGhost} onChange={(e) => setShowRawGhost((e.target as HTMLInputElement).checked)} />
                  <span>Raw ghost</span>
                </label>
              </div>
            )}

            <div class="field-row">
              <div class="field">
                <label class="field-label">Panel Width</label>
                <div class="pill-group full">
                  {([12, 6, 4] as const).map((w) => (
                    <button key={w} class={`btn sm ${colSpan === w ? "active" : ""}`} onClick={() => setColSpan(w)}>
                      {w === 12 ? "Full" : w === 6 ? "Half (½)" : "Third (⅓)"}
                    </button>
                  ))}
                </div>
              </div>
              <div class="field">
                <label class="field-label">Height: {height}px</label>
                <input
                  type="range"
                  min="180"
                  max="560"
                  step="10"
                  value={height}
                  onInput={(e) => setHeight(Number((e.target as HTMLInputElement).value))}
                />
              </div>
            </div>
          </div>
        </div>

        <div class="modal-foot">
          <button class="btn" onClick={onClose}>Cancel</button>
          <button class="btn primary" disabled={!canSubmit} onClick={handleSubmit}>
            {isNew ? "Add Panel to Dashboard" : "Save Panel Changes"}
          </button>
        </div>
      </div>
    </div>
  );
}
