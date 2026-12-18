import { useState } from "preact/hooks";
import { inferUnitForMetric } from "../lib/math";
import type { DashboardViewConfig, KpiSlot, UnitFormat } from "../lib/types";

interface KpiEditorModalProps {
  view: DashboardViewConfig;
  availableMetrics: string[];
  onSave: (patch: Partial<DashboardViewConfig>) => void;
  onClose: () => void;
}

export function KpiEditorModal({
  view,
  availableMetrics,
  onSave,
  onClose,
}: KpiEditorModalProps) {
  const [slots, setSlots] = useState<KpiSlot[]>(view.kpiSlots);
  const [compactKpis, setCompactKpis] = useState(view.compactKpis);
  const [deselectedDisplay, setDeselectedDisplay] = useState(view.deselectedRunsDisplay || "hide");
  const [tokPerStep, setTokPerStep] = useState(view.tokPerStep ? String(view.tokPerStep) : "");
  const [totalSteps, setTotalSteps] = useState(view.totalSteps ? String(view.totalSteps) : "");
  const [newMetric, setNewMetric] = useState(availableMetrics[0] || "$step");

  const addSlot = () => {
    if (!newMetric) return;
    const label =
      newMetric === "$step"
        ? "STEP"
        : newMetric === "$eta"
          ? "EST. LEFT"
          : newMetric.split("/").pop()!.toUpperCase().slice(0, 14);
    setSlots((prev) => [
      ...prev,
      {
        id: `kpi-${Date.now().toString(36)}`,
        label,
        metric: newMetric,
        format: newMetric.startsWith("$") ? "raw" : inferUnitForMetric(newMetric),
      },
    ]);
  };

  const move = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= slots.length) return;
    const next = [...slots];
    [next[idx], next[target]] = [next[target], next[idx]];
    setSlots(next);
  };

  const handleSave = () => {
    onSave({
      kpiSlots: slots,
      compactKpis,
      deselectedRunsDisplay: deselectedDisplay,
      tokPerStep: tokPerStep.trim() ? Number(tokPerStep) : null,
      totalSteps: totalSteps.trim() ? Number(totalSteps) : null,
    });
    onClose();
  };

  return (
    <div class="modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div class="modal">
        <div class="modal-head">
          <span>Customize KPI Strip &amp; Token/ETA Scaling</span>
          <button class="btn icon" onClick={onClose}>×</button>
        </div>

        <div class="modal-body">
          <div class="field-row">
            <div class="field">
              <label class="field-label">Tokens / Step Multiplier (fallback for X: Tokens)</label>
              <input
                class="input"
                type="number"
                placeholder="e.g. 524288"
                value={tokPerStep}
                onInput={(e) => setTokPerStep((e.target as HTMLInputElement).value)}
              />
            </div>
            <div class="field">
              <label class="field-label">Target Total Steps (for Progress &amp; ETA)</label>
              <input
                class="input"
                type="number"
                placeholder="e.g. 48256"
                value={totalSteps}
                onInput={(e) => setTotalSteps((e.target as HTMLInputElement).value)}
              />
            </div>
          </div>

          <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
            <input type="checkbox" checked={compactKpis} onChange={(e) => setCompactKpis((e.target as HTMLInputElement).checked)} />
            <span>Compact 3-slot KPI cards</span>
          </label>

          <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={deselectedDisplay === "dim"}
              onChange={(e) => setDeselectedDisplay((e.target as HTMLInputElement).checked ? "dim" : "hide")}
            />
            <span>Show deselected runs greyed out (instead of hiding them from KPIs and charts)</span>
          </label>

          <div class="field">
            <label class="field-label">Active KPI Slots (up to 6 shown per card)</label>
            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              {slots.map((slot, i) => (
                <div key={slot.id} style={{ display: "flex", gap: "6px", alignItems: "center" }}>
                  <input
                    class="input"
                    style={{ width: "120px" }}
                    value={slot.label}
                    onInput={(e) => {
                      const val = (e.target as HTMLInputElement).value;
                      setSlots((prev) => prev.map((s, idx) => (idx === i ? { ...s, label: val } : s)));
                    }}
                  />
                  <span class="badge" style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis" }}>
                    {slot.metric}
                  </span>
                  <select
                    class="select"
                    value={slot.format || "auto"}
                    onChange={(e) => {
                      const val = (e.target as HTMLSelectElement).value as UnitFormat;
                      setSlots((prev) => prev.map((s, idx) => (idx === i ? { ...s, format: val } : s)));
                    }}
                  >
                    <option value="auto">auto</option>
                    <option value="nats">nats</option>
                    <option value="pct">%</option>
                    <option value="kps">K/s</option>
                    <option value="delta">Δ</option>
                    <option value="raw">raw</option>
                  </select>
                  <button class="btn icon" onClick={() => move(i, -1)}>↑</button>
                  <button class="btn icon" onClick={() => move(i, 1)}>↓</button>
                  <button class="btn icon danger" onClick={() => setSlots((prev) => prev.filter((_, idx) => idx !== i))}>×</button>
                </div>
              ))}
            </div>
          </div>

          <div style={{ display: "flex", gap: "6px" }}>
            <select
              class="select"
              style={{ flex: 1 }}
              value={newMetric}
              onChange={(e) => setNewMetric((e.target as HTMLSelectElement).value)}
            >
              <option value="$step">$step (Current Step)</option>
              <option value="$eta">$eta (Estimated Time Remaining)</option>
              {availableMetrics.map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
            <button class="btn" onClick={addSlot}>+ Add Slot</button>
          </div>
        </div>

        <div class="modal-foot">
          <button class="btn" onClick={onClose}>Cancel</button>
          <button class="btn primary" onClick={handleSave}>Apply KPI Settings</button>
        </div>
      </div>
    </div>
  );
}
