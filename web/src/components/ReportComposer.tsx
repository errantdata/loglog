import { marked } from "marked";
import { useState } from "preact/hooks";
import { createReportApi } from "../lib/api";
import type { DashboardViewConfig, FrozenReportSummary, ReportBlock, RunMeta } from "../lib/types";

interface ReportComposerProps {
  runs: RunMeta[];
  view: DashboardViewConfig;
  reports: FrozenReportSummary[];
  onCreated: (report: FrozenReportSummary) => void;
  readOnly?: boolean;
}

export function ReportComposer({ runs, view, reports, onCreated, readOnly = false }: ReportComposerProps) {
  const [title, setTitle] = useState("Experiment Scaling Report");
  const [description, setDescription] = useState("");
  const [selectedRuns, setSelectedRuns] = useState<string[]>(
    runs.filter((r) => !view.hiddenRuns.includes(r.run_key)).map((r) => r.run_key)
  );
  const [maxStep, setMaxStep] = useState("");
  const [blocks, setBlocks] = useState<ReportBlock[]>(() => [
    {
      id: "blk-md-0",
      type: "markdown",
      content:
        "## Summary\n\nFrozen snapshot comparing runs at matched tokens/steps. Charts below remain fully interactive offline (zoom, crosshairs, Log/Linear, smoothing, PNG/SVG export).",
    },
    { id: "blk-kpi-0", type: "kpi_strip" },
    ...view.panels.map((p, idx) => ({
      id: `blk-p-${idx}`,
      type: "panel" as const,
      panel: { ...p },
    })),
    { id: "blk-cfg-0", type: "config_diff", onlyDiff: true },
    { id: "blk-code-0", type: "code_diff" },
    { id: "blk-art-0", type: "artifacts" },
  ]);
  const [previewMdId, setPreviewMdId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [createdResult, setCreatedResult] = useState<(FrozenReportSummary & { html_bytes: number }) | null>(null);
  const [error, setError] = useState<string | null>(null);

  const toggleRun = (rk: string) => {
    setSelectedRuns((prev) => (prev.includes(rk) ? prev.filter((x) => x !== rk) : [...prev, rk]));
  };

  const moveBlock = (idx: number, dir: -1 | 1) => {
    const t = idx + dir;
    if (t < 0 || t >= blocks.length) return;
    const next = [...blocks];
    [next[idx], next[t]] = [next[t], next[idx]];
    setBlocks(next);
  };

  const removeBlock = (idx: number) => {
    setBlocks((prev) => prev.filter((_, i) => i !== idx));
  };

  const addMarkdownBlock = () => {
    setBlocks((prev) => [
      ...prev,
      { id: `blk-md-${Date.now().toString(36)}`, type: "markdown", content: "### Observation\n\n- Key finding..." },
    ]);
  };

  const handleFreeze = async () => {
    setSubmitting(true);
    setError(null);
    try {
      const res = await createReportApi({
        title: title.trim() || "Frozen Experiment Report",
        description: description.trim(),
        blocks,
        run_keys: selectedRuns.length ? selectedRuns : runs.map((r) => r.run_key),
        panels: blocks
          .filter((b): b is Extract<ReportBlock, { type: "panel" }> => b.type === "panel")
          .map((b) => b.panel),
        view_settings: view,
        max_step: maxStep.trim() ? Number(maxStep) : null,
        include_code_diffs: blocks.some((b) => b.type === "code_diff"),
        include_artifacts: blocks.some((b) => b.type === "artifacts"),
      });
      setCreatedResult(res.report);
      onCreated(res.report);
    } catch (e: any) {
      setError(String(e?.message || e));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
      {readOnly ? (
        <div class="panel">
          <div class="panel-head" style={{ marginBottom: 0 }}>
            <div class="panel-title-wrap">
              <div class="panel-title">Frozen Snapshot Reports</div>
              <div class="panel-sub">
                Read-only shared mode — creating new snapshots is disabled (restart with <code>--allow-writes</code> to enable). Existing frozen reports can still be opened or downloaded below.
              </div>
            </div>
          </div>
        </div>
      ) : (
      <div class="panel">
        <div class="panel-head">
          <div class="panel-title-wrap">
            <div class="panel-title">Freeze Shareable Snapshot Report</div>
            <div class="panel-sub">
              Generates an immutable local permalink (/r/&lt;hash&gt;) AND a single self-contained offline .html file
            </div>
          </div>
          <div class="controls">
            <button class="btn" onClick={addMarkdownBlock}>+ Markdown Section</button>
            <button class="btn primary" disabled={submitting} onClick={handleFreeze}>
              {submitting ? "Freezing..." : "❄ Freeze Report"}
            </button>
          </div>
        </div>

        {createdResult && (
          <div
            class="explorer-group"
            style={{
              marginBottom: "12px",
              borderColor: "var(--success)",
              display: "flex",
              flexWrap: "wrap",
              justifyContent: "space-between",
              alignItems: "center",
              gap: "10px",
            }}
          >
            <div>
              <b>Frozen Report {createdResult.hash}</b>{" "}
              <span class="badge live">{(createdResult.html_bytes / 1024).toFixed(1)} KiB offline HTML</span>
              <div class="panel-sub" style={{ marginTop: "2px" }}>
                Immutable snapshot saved — future training steps will never mutate this report.
              </div>
            </div>
            <div class="controls">
              <a class="btn primary" href={createdResult.permalink} target="_blank" rel="noreferrer">
                Open {createdResult.permalink} ↗
              </a>
              <a class="btn" href={createdResult.download_url} download>
                Download Offline .html
              </a>
            </div>
          </div>
        )}

        {error && <div style={{ color: "var(--danger)", marginBottom: "10px" }}>Error: {error}</div>}

        <div class="field-row" style={{ marginBottom: "10px" }}>
          <div class="field">
            <label class="field-label">Report Title</label>
            <input class="input" value={title} onInput={(e) => setTitle((e.target as HTMLInputElement).value)} />
          </div>
          <div class="field">
            <label class="field-label">Subtitle / Description</label>
            <input
              class="input"
              placeholder="Optional summary line"
              value={description}
              onInput={(e) => setDescription((e.target as HTMLInputElement).value)}
            />
          </div>
          <div class="field">
            <label class="field-label">Immutable Step Cutoff (blank = latest)</label>
            <input
              class="input"
              type="number"
              placeholder="e.g. 20000"
              value={maxStep}
              onInput={(e) => setMaxStep((e.target as HTMLInputElement).value)}
            />
          </div>
        </div>

        <div class="field" style={{ marginBottom: "12px" }}>
          <label class="field-label">Runs Included in Snapshot ({selectedRuns.length}/{runs.length})</label>
          <div class="chip-list">
            {runs.map((r) => (
              <button
                key={r.run_key}
                class={`chip ${selectedRuns.includes(r.run_key) ? "selected" : ""}`}
                onClick={() => toggleRun(r.run_key)}
              >
                {view.runAliases[r.run_key] || r.name} (step {r.last_step})
              </button>
            ))}
          </div>
        </div>

        <div class="field">
          <label class="field-label">Report Blocks (interleave Markdown narratives with interactive panels)</label>
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            {blocks.map((blk, idx) => (
              <div key={blk.id} class="explorer-group">
                <div class="panel-head" style={{ marginBottom: blk.type === "markdown" ? "6px" : 0 }}>
                  <div class="panel-title" style={{ fontSize: "13px" }}>
                    <span class="badge">{blk.type}</span>
                    {blk.type === "panel" && <span>{blk.panel.title}</span>}
                    {blk.type === "kpi_strip" && <span>Pinned Run KPI Cards</span>}
                    {blk.type === "config_diff" && <span>Diff-Only Hyperparameter Table</span>}
                    {blk.type === "code_diff" && <span>Captured Git Code Snapshots</span>}
                    {blk.type === "artifacts" && <span>Logged Artifacts Manifest</span>}
                  </div>
                  <div class="controls">
                    {blk.type === "markdown" && (
                      <button
                        class="btn sm"
                        onClick={() => setPreviewMdId(previewMdId === blk.id ? null : blk.id)}
                      >
                        {previewMdId === blk.id ? "Edit MD" : "Preview"}
                      </button>
                    )}
                    <button class="btn icon" onClick={() => moveBlock(idx, -1)}>↑</button>
                    <button class="btn icon" onClick={() => moveBlock(idx, 1)}>↓</button>
                    <button class="btn icon danger" onClick={() => removeBlock(idx)}>×</button>
                  </div>
                </div>

                {blk.type === "markdown" &&
                  (previewMdId === blk.id ? (
                    <div
                      class="md-body"
                      style={{ padding: "6px 8px", background: "var(--card)", borderRadius: "6px" }}
                      dangerouslySetInnerHTML={{ __html: marked.parse(blk.content) as string }}
                    />
                  ) : (
                    <textarea
                      class="textarea"
                      rows={4}
                      value={blk.content}
                      onInput={(e) => {
                        const val = (e.target as HTMLTextAreaElement).value;
                        setBlocks((prev) =>
                          prev.map((b, i) => (i === idx && b.type === "markdown" ? { ...b, content: val } : b))
                        );
                      }}
                    />
                  ))}
              </div>
            ))}
          </div>
        </div>
      </div>
      )}

      {/* Existing frozen reports */}
      <div class="panel">
        <div class="panel-head">
          <div class="panel-title">Saved Frozen Reports ({reports.length})</div>
        </div>
        {!reports.length ? (
          <div class="panel-sub">No frozen reports yet. Click "Freeze Report" above or run `loglog freeze`.</div>
        ) : (
          <div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Hash</th>
                  <th>Title</th>
                  <th>Runs</th>
                  <th>Created</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {reports.map((r) => (
                  <tr key={r.hash}>
                    <td><code>{r.hash}</code></td>
                    <td><b>{r.title}</b>{r.description ? <div class="panel-sub">{r.description}</div> : null}</td>
                    <td>{r.run_keys.length}</td>
                    <td>{new Date(r.created_at * 1000).toLocaleString()}</td>
                    <td>
                      <div class="controls">
                        <a class="btn sm" href={r.permalink} target="_blank" rel="noreferrer">Open /r/{r.hash}</a>
                        <a class="btn sm" href={r.download_url} download>Download .html</a>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
