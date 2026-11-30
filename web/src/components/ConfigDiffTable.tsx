import { useMemo, useState } from "preact/hooks";
import { getRunColor } from "../lib/colors";
import type { ConfigDiffResponse, RunMeta } from "../lib/types";

interface ConfigDiffTableProps {
  data: ConfigDiffResponse | null;
  allRuns: RunMeta[];
  runColors?: Record<string, string>;
  runAliases?: Record<string, string>;
  onlyDiff: boolean;
  onToggleOnlyDiff?: (next: boolean) => void;
}

function fmtCell(v: any): string {
  if (v === undefined || v === null) return "—";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

export function ConfigDiffTable({
  data,
  allRuns,
  runColors = {},
  runAliases = {},
  onlyDiff,
  onToggleOnlyDiff,
}: ConfigDiffTableProps) {
  const [search, setSearch] = useState("");

  const visibleRows = useMemo(() => {
    if (!data) return [];
    const q = search.trim().toLowerCase();
    return data.rows.filter((r) => {
      if (onlyDiff && data.runs.length > 1 && !r.differs) return false;
      if (!q) return true;
      if (r.key.toLowerCase().includes(q)) return true;
      return Object.values(r.values).some((v) => fmtCell(v).toLowerCase().includes(q));
    });
  }, [data, onlyDiff, search]);

  if (!data || data.runs.length === 0) {
    return (
      <div class="panel">
        <div class="panel-title">Hyperparameter Config Diff</div>
        <div class="panel-sub" style={{ marginTop: "6px" }}>
          No runs with config.json metadata selected. (Raw TensorBoard tfevents runs do not emit config.json unless logged via LogLog SDK.)
        </div>
      </div>
    );
  }

  return (
    <div class="panel">
      <div class="panel-head">
        <div class="panel-title-wrap">
          <div class="panel-title">
            <span>Hyperparameter Comparison</span>
            <span class="badge">{visibleRows.length} / {data.total_keys} keys</span>
            {onlyDiff && data.identical_hidden > 0 && (
              <span class="badge">{data.identical_hidden} identical hidden</span>
            )}
          </div>
          <div class="panel-sub">Automatically highlights parameters that differ across selected runs</div>
        </div>
        <div class="controls">
          <input
            class="input"
            placeholder="Search params..."
            value={search}
            onInput={(e) => setSearch((e.target as HTMLInputElement).value)}
          />
          {onToggleOnlyDiff && (
            <button
              class={`btn ${onlyDiff ? "active" : ""}`}
              onClick={() => onToggleOnlyDiff(!onlyDiff)}
            >
              {onlyDiff ? "Diff Only: ON" : "Diff Only: OFF"}
            </button>
          )}
        </div>
      </div>

      {visibleRows.length === 0 ? (
        <div class="panel-sub" style={{ padding: "12px 0" }}>
          {data.total_keys === 0
            ? "Selected runs have no logged hyperparameters."
            : "All hyperparameters are identical across the selected runs (toggle Diff Only off to inspect all keys)."}
        </div>
      ) : (
        <div style={{ overflowX: "auto", maxHeight: "520px", overflowY: "auto" }}>
          <table class="data-table">
            <thead>
              <tr>
                <th>Parameter</th>
                {data.runs.map((r) => {
                  const idx = Math.max(0, allRuns.findIndex((x) => x.run_key === r.run_key));
                  const color = getRunColor(r.run_key, idx, runColors);
                  return (
                    <th key={r.run_key} class="run-col">
                      <span style={{ color, marginRight: "5px" }}>●</span>
                      {runAliases[r.run_key] || r.name}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {visibleRows.map((row) => (
                <tr key={row.key} class={row.differs ? "diff-row" : ""}>
                  <td style={{ fontWeight: row.differs ? 600 : 400 }}>{row.key}</td>
                  {data.runs.map((r) => (
                    <td key={r.run_key}>{fmtCell(row.values[r.run_key])}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
