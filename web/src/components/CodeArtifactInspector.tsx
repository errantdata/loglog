import { useEffect, useState } from "preact/hooks";
import { fetchCodeDiff, fetchRunDetails, fetchRunMediaJson } from "../lib/api";
import type { CodeDiffResponse, RunDetailsResponse, RunMeta } from "../lib/types";

interface CodeDiffViewProps {
  diffText: string;
  emptyText?: string;
}

export function CodeDiffView({ diffText, emptyText = "No code patch captured for this run." }: CodeDiffViewProps) {
  const body = stripSnapshotHeader(diffText);
  if (!body.trim()) {
    return <div class="panel-sub" style={{ padding: "8px 0" }}>{emptyText}</div>;
  }
  const lines = body.split("\n");
  return (
    <pre class="code-diff">
      {lines.map((line, i) => {
        let cls = "diff-line";
        if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git") || line.startsWith("#")) {
          cls += " meta";
        } else if (line.startsWith("@@")) {
          cls += " hunk";
        } else if (line.startsWith("+")) {
          cls += " add";
        } else if (line.startsWith("-")) {
          cls += " del";
        }
        return (
          <div key={i} class={cls}>
            {line || " "}
          </div>
        );
      })}
    </pre>
  );
}

/**
 * code.patch files start with a "# LogLog Code Snapshot" comment block (repo, commit, branch,
 * dirty…). The inspector already shows commit/branch/dirty above the diff, so drop the block.
 */
function stripSnapshotHeader(text: string): string {
  if (!text.startsWith("# LogLog Code Snapshot")) return text;
  const lines = text.split("\n");
  let i = 0;
  while (i < lines.length && lines[i].startsWith("#")) i++;
  while (i < lines.length && !lines[i].trim()) i++;
  return lines.slice(i).join("\n");
}

function fmtBytes(b: number): string {
  if (b >= 1e9) return `${(b / 1e9).toFixed(2)} GB`;
  if (b >= 1e6) return `${(b / 1e6).toFixed(2)} MB`;
  if (b >= 1e3) return `${(b / 1e3).toFixed(1)} KB`;
  return `${b} B`;
}

function MediaPayloadViewer({ data, item, runKey }: { data: any; item: any; runKey?: string }) {
  if (item.type === "image" && runKey) {
    const src = `/api/run/media?run_key=${encodeURIComponent(runKey)}&file=${encodeURIComponent(item.file)}`;
    return (
      <div>
        <img src={src} alt={item.caption || item.key} style={{ maxWidth: "100%", borderRadius: "6px", border: "1px solid var(--border)" }} />
        {item.caption && <div class="panel-sub" style={{ marginTop: "4px" }}>{item.caption}</div>}
      </div>
    );
  }
  if (item.type === "html" && runKey) {
    const src = `/api/run/media?run_key=${encodeURIComponent(runKey)}&file=${encodeURIComponent(item.file)}`;
    return (
      <iframe
        src={src}
        sandbox="allow-scripts"
        style={{ width: "100%", height: "320px", border: "1px solid var(--border)", borderRadius: "6px", background: "#fff" }}
      />
    );
  }
  if (!data) return <div class="panel-sub">Loading media...</div>;

  if (data._type === "table") {
    return (
      <div style={{ overflowX: "auto", maxHeight: "320px" }}>
        <table class="data-table">
          <thead>
            <tr>
              {(data.columns || []).map((c: string) => <th key={c}>{c}</th>)}
            </tr>
          </thead>
          <tbody>
            {(data.data || []).map((row: any[], ri: number) => (
              <tr key={ri}>
                {row.map((cell, ci) => <td key={ci}>{typeof cell === "object" ? JSON.stringify(cell) : String(cell)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  if (data._type === "plot" && data.chart_type === "bar" && data.table) {
    const cols: string[] = data.table.columns || [];
    const li = cols.indexOf(data.fields?.label);
    const vi = cols.indexOf(data.fields?.value);
    const rows: [string, number][] = (data.table.data || []).map((r: any[]) => [
      String(r[li >= 0 ? li : 0]),
      Number(r[vi >= 0 ? vi : 1]) || 0,
    ]);
    const maxV = Math.max(1e-9, ...rows.map((r) => r[1]));
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
        {data.title && <div style={{ fontWeight: 600 }}>{data.title}</div>}
        {rows.map(([lbl, val]) => (
          <div key={lbl} style={{ display: "grid", gridTemplateColumns: "140px 1fr 90px", gap: "8px", alignItems: "center", fontFamily: "var(--mono)", fontSize: "12px" }}>
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{lbl}</span>
            <div style={{ background: "var(--surface)", height: "14px", borderRadius: "4px", overflow: "hidden" }}>
              <div style={{ width: `${(100 * val) / maxV}%`, height: "100%", background: "var(--series-1)" }} />
            </div>
            <span style={{ textAlign: "right" }}>{val.toLocaleString()}</span>
          </div>
        ))}
      </div>
    );
  }

  if (data._type === "histogram" && Array.isArray(data.values)) {
    const vals: number[] = data.values;
    const maxV = Math.max(1e-9, ...vals);
    return (
      <div style={{ display: "flex", alignItems: "flex-end", gap: "2px", height: "110px", paddingTop: "8px" }}>
        {vals.map((v, i) => (
          <div
            key={i}
            title={`bin ${i}: ${v}`}
            style={{
              flex: 1,
              height: `${Math.max(2, (100 * v) / maxV)}%`,
              background: "var(--series-1)",
              borderRadius: "2px 2px 0 0",
            }}
          />
        ))}
      </div>
    );
  }

  return (
    <pre class="code-diff" style={{ padding: "10px", maxHeight: "260px" }}>
      {JSON.stringify(data, null, 2)}
    </pre>
  );
}

type InspectorTab = "code" | "artifacts" | "media" | "env";

/** What belongs on each tab and how it gets there — shown whenever a tab (or the whole page) is empty. */
const TAB_GUIDE: Record<InspectorTab, { title: string; what: string; how: string; auto?: boolean }> = {
  code: {
    title: "Code",
    what: "Git commit, branch and uncommitted diff the run was launched from.",
    how: "loglog.init(...)  # inside a git repo",
    auto: true,
  },
  artifacts: {
    title: "Artifacts",
    what: "Versioned files a run produced or consumed: checkpoints, datasets, eval outputs.",
    how: 'run.log_artifact("ckpt/", type="model")',
  },
  media: {
    title: "Tables & Media",
    what: "Rich results logged alongside scalars: tables, images, histograms, HTML.",
    how: 'loglog.log({"preds": loglog.Table(columns=[...], data=rows)})',
  },
  env: {
    title: "Environment",
    what: "Package versions of the training environment (pip freeze), for reproducing the run.",
    how: "loglog.init(...)  # pip freeze at start-up",
    auto: true,
  },
};

function TabEmpty({ tab, note }: { tab: InspectorTab; note?: string }) {
  const g = TAB_GUIDE[tab];
  return (
    <div class="inspector-empty">
      <div class="inspector-empty-what">{note || `Nothing here yet. ${g.what}`}</div>
      <div class="inspector-empty-how">
        <span>{g.auto ? "Captured automatically by" : "Log with"}</span>
        <code>{g.how}</code>
      </div>
    </div>
  );
}

/**
 * Whole-page explainer shown when a run has no code, artifacts or media (the environment
 * freeze alone doesn't count — it's captured for every SDK run). Sections that *do* have
 * data are marked and clickable.
 */
function InspectorIntro({
  run,
  recorded,
  onOpen,
}: {
  run: RunMeta | undefined;
  recorded: Record<InspectorTab, boolean>;
  onOpen: (tab: InspectorTab) => void;
}) {
  const isTb = run?.source === "tfevents";
  return (
    <div class="inspector-intro">
      <div class="inspector-intro-head">
        <h2>Code & Artifacts</h2>
        <p>
          Everything needed to reproduce or audit a run, beyond its metrics.{" "}
          {isTb
            ? "This run was read from TensorBoard event files, which only contain scalars — log it with the LogLog SDK to fill this page."
            : `No code, artifacts or media have been recorded for ${run ? `“${run.name}”` : "this run"} yet.`}
        </p>
      </div>
      <div class="inspector-intro-grid">
        {(Object.keys(TAB_GUIDE) as InspectorTab[]).map((k) => {
          const g = TAB_GUIDE[k];
          const has = recorded[k];
          const body = (
            <>
              <div class="inspector-intro-title">
                <span>{g.title}</span>
                {has ? <span class="badge live">recorded · view</span> : g.auto && <span class="badge">automatic</span>}
              </div>
              <div class="inspector-intro-what">{g.what}</div>
              <code>{g.how}</code>
            </>
          );
          return has ? (
            <button key={k} type="button" class="inspector-intro-item recorded" onClick={() => onOpen(k)}>
              {body}
            </button>
          ) : (
            <div key={k} class="inspector-intro-item">
              {body}
            </div>
          );
        })}
      </div>
    </div>
  );
}

interface CodeArtifactInspectorProps {
  runs: RunMeta[];
  initialRunKey: string | null;
  hideCode?: boolean;
}

export function CodeArtifactInspector({ runs, initialRunKey, hideCode = false }: CodeArtifactInspectorProps) {
  const [runA, setRunA] = useState<string>(initialRunKey || runs[0]?.run_key || "");
  const [runB, setRunB] = useState<string>("");
  const [subTab, setSubTab] = useState<InspectorTab>("code");
  const [codeDiff, setCodeDiff] = useState<CodeDiffResponse | null>(null);
  const [details, setDetails] = useState<RunDetailsResponse | null>(null);
  const [selectedMediaIdx, setSelectedMediaIdx] = useState<number>(0);
  const [mediaData, setMediaData] = useState<any>(null);
  const [envFilter, setEnvFilter] = useState("");
  const [loading, setLoading] = useState(true);
  /** User clicked through the empty-page overview to a section that has data. */
  const [showTabs, setShowTabs] = useState(false);

  useEffect(() => {
    if (initialRunKey && runs.some((r) => r.run_key === initialRunKey)) {
      setRunA(initialRunKey);
    } else if (!runA && runs[0]) {
      setRunA(runs[0].run_key);
    }
  }, [initialRunKey, runs]);

  useEffect(() => setShowTabs(false), [runA]);

  useEffect(() => {
    if (!runA) return;
    // Drop the previous run's data immediately and ignore late responses from earlier
    // selections, so nothing from run X is ever shown under run Y.
    let cancelled = false;
    setLoading(true);
    setCodeDiff(null);
    setDetails(null);
    Promise.allSettled([fetchCodeDiff(runA, runB || undefined), fetchRunDetails(runA)]).then(([diff, det]) => {
      if (cancelled) return;
      setCodeDiff(diff.status === "fulfilled" ? diff.value : null);
      setDetails(det.status === "fulfilled" ? det.value : null);
      setSelectedMediaIdx(0);
      setMediaData(null);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [runA, runB]);

  useEffect(() => {
    if (!details || !details.media[selectedMediaIdx]) return;
    const item = details.media[selectedMediaIdx];
    if (item.type === "table" || item.type === "plot" || item.type === "histogram" || item.type === "json") {
      fetchRunMediaJson(runA, item.file).then(setMediaData).catch(() => setMediaData(null));
    } else {
      setMediaData(null);
    }
  }, [details, selectedMediaIdx, runA]);

  if (!runs.length) {
    return <div class="panel"><div class="panel-sub">No runs loaded.</div></div>;
  }

  const filteredEnv = (details?.env || "")
    .split("\n")
    .filter((ln) => !envFilter.trim() || ln.toLowerCase().includes(envFilter.toLowerCase()))
    .join("\n");

  const runMeta = runs.find((r) => r.run_key === runA);
  const loaded = !loading;
  const codeHidden = Boolean(hideCode || codeDiff?.hidden || details?.hidden_code);
  const hiddenNote =
    codeDiff?.message ||
    details?.hidden_message ||
    "Code & environment inspection is hidden in shared mode (restart with --expose-code to enable).";
  const diffBody = stripSnapshotHeader(codeDiff?.diff || "");
  const recorded: Record<InspectorTab, boolean> = {
    code: Boolean(!codeHidden && (diffBody.trim() || codeDiff?.git_a?.commit)),
    artifacts: Boolean(details?.artifacts.length),
    media: Boolean(details?.media.length),
    env: Boolean(!codeHidden && details?.env?.trim()),
  };
  const nothingRecorded =
    loaded && !codeHidden && !runB && !showTabs && !recorded.code && !recorded.artifacts && !recorded.media;
  const cleanCommit = !runB && !diffBody.trim() && codeDiff?.git_a?.commit ? String(codeDiff.git_a.commit).slice(0, 10) : null;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
      <div class="panel">
        <div class="panel-head">
          <div class="controls">
            <span class="field-label">Run A:</span>
            <select class="select" value={runA} onChange={(e) => setRunA((e.target as HTMLSelectElement).value)}>
              {runs.map((r) => (
                <option key={r.run_key} value={r.run_key}>{r.name} ({r.project})</option>
              ))}
            </select>

            {!nothingRecorded && subTab === "code" && (
              <>
                <span class="field-label" style={{ marginLeft: "8px" }}>Compare vs Run B:</span>
                <select class="select" value={runB} onChange={(e) => setRunB((e.target as HTMLSelectElement).value)}>
                  <option value="">(Single run code.patch)</option>
                  {runs.filter((r) => r.run_key !== runA).map((r) => (
                    <option key={r.run_key} value={r.run_key}>{r.name} ({r.project})</option>
                  ))}
                </select>
              </>
            )}
          </div>

          {!nothingRecorded && (
            <div class="nav-tabs">
              <button class={`nav-tab ${subTab === "code" ? "active" : ""}`} onClick={() => setSubTab("code")}>
                Code Diff
              </button>
              <button class={`nav-tab ${subTab === "artifacts" ? "active" : ""}`} onClick={() => setSubTab("artifacts")}>
                Artifacts ({details?.artifacts.length ?? 0})
              </button>
              <button class={`nav-tab ${subTab === "media" ? "active" : ""}`} onClick={() => setSubTab("media")}>
                Tables &amp; Media ({details?.media.length ?? 0})
              </button>
              <button class={`nav-tab ${subTab === "env" ? "active" : ""}`} onClick={() => setSubTab("env")}>
                Environment
              </button>
            </div>
          )}
        </div>

        {!loaded && <div class="panel-sub" style={{ padding: "8px 0" }}>Loading…</div>}

        {nothingRecorded && (
          <InspectorIntro
            run={runMeta}
            recorded={recorded}
            onOpen={(tab) => {
              setSubTab(tab);
              setShowTabs(true);
            }}
          />
        )}

        {loaded && !nothingRecorded && subTab === "code" && (
          <div>
            {codeHidden ? (
              <div class="inspector-empty">
                <div class="inspector-empty-what">{hiddenNote}</div>
                <div class="inspector-empty-how">
                  <span>Artifacts and logged Tables &amp; Media remain viewable using the tabs above.</span>
                </div>
              </div>
            ) : (
              <>
                {codeDiff?.git_a?.commit && (
                  <div class="panel-sub" style={{ marginBottom: "8px", display: "flex", flexWrap: "wrap", gap: "10px" }}>
                    <span>Run A commit: <b>{String(codeDiff.git_a.commit).slice(0, 10)}</b> ({codeDiff.git_a.branch || "detached"}) {codeDiff.git_a.dirty ? "· dirty" : "· clean"}</span>
                    {codeDiff.git_b?.commit && (
                      <span>Run B commit: <b>{String(codeDiff.git_b.commit).slice(0, 10)}</b> ({codeDiff.git_b.branch || "detached"})</span>
                    )}
                  </div>
                )}
                {diffBody.trim() ? (
                  <CodeDiffView diffText={diffBody} />
                ) : runB ? (
                  <div class="inspector-empty">
                    <div class="inspector-empty-what">No differences between the two runs' code snapshots.</div>
                  </div>
                ) : (
                  <TabEmpty
                    tab="code"
                    note={cleanCommit ? `Working tree was clean at ${cleanCommit} — no uncommitted changes to show.` : undefined}
                  />
                )}
              </>
            )}
          </div>
        )}

        {loaded && !nothingRecorded && subTab === "artifacts" && (
          <div>
            {!details?.artifacts.length ? (
              <TabEmpty tab="artifacts" />
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                {details.artifacts.map((art: any) => (
                  <div key={art.id || art.name} class="explorer-group">
                    <div class="panel-head" style={{ marginBottom: "6px" }}>
                      <div class="panel-title">
                        <span>{art.name}:{art.version}</span>
                        <span class="badge">{art.type}</span>
                        {(art.storage_tiers || []).map((t: string) => (
                          <span key={t} class={`badge ${t === "blob" ? "live" : "pin"}`}>
                            {t === "blob" ? "SHA-256 blob" : t === "manifest" ? "Tier-2 manifest" : "URI ref"}
                          </span>
                        ))}
                        {(art.aliases || []).map((a: string) => (
                          <span key={a} class="badge">{a}</span>
                        ))}
                      </div>
                      <span class="panel-sub">
                        {art.file_count} file(s) · {fmtBytes(art.total_bytes || 0)}
                        {art.logged_step != null ? ` · step ${art.logged_step}` : ""}
                      </span>
                    </div>
                    {art.description && <div class="panel-sub" style={{ marginBottom: "6px" }}>{art.description}</div>}
                    <div class="table-scroll">
                      <table class="data-table">
                        <thead>
                          <tr>
                            <th>Path</th>
                            <th>Storage</th>
                            <th>Size</th>
                            <th>SHA-256 / URI</th>
                          </tr>
                        </thead>
                        <tbody>
                          {Object.entries(art.entries || {}).slice(0, 50).map(([logical, ent]: [string, any]) => (
                            <tr key={logical}>
                              <td>{logical}</td>
                              <td>{ent.storage}{ent.partial_hash ? " (fast-hash)" : ""}</td>
                              <td>{fmtBytes(ent.size || 0)}</td>
                              <td style={{ maxWidth: "360px", overflow: "hidden", textOverflow: "ellipsis" }}>
                                {ent.uri || (ent.sha256 ? `${String(ent.sha256).slice(0, 16)}…` : "—")}
                                {ent.source_path ? ` (${ent.source_path})` : ""}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {loaded && !nothingRecorded && subTab === "media" && (
          <div>
            {!details?.media.length ? (
              <TabEmpty tab="media" />
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                <div class="chip-list">
                  {details.media.map((item: any, idx: number) => (
                    <button
                      key={`${item.file}-${idx}`}
                      class={`chip ${selectedMediaIdx === idx ? "selected" : ""}`}
                      onClick={() => setSelectedMediaIdx(idx)}
                    >
                      [{item.type}] {item.key} (step {item.step})
                    </button>
                  ))}
                </div>
                {details.media[selectedMediaIdx] && (
                  <div class="explorer-group">
                    <MediaPayloadViewer
                      data={mediaData}
                      item={details.media[selectedMediaIdx]}
                      runKey={runA}
                    />
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {loaded && !nothingRecorded && subTab === "env" && (
          <div>
            {codeHidden ? (
              <div class="inspector-empty">
                <div class="inspector-empty-what">{hiddenNote}</div>
              </div>
            ) : (
              <>
                {details?.env?.trim() && (
                  <div class="controls" style={{ marginBottom: "8px" }}>
                    <input
                      class="input"
                      placeholder="Filter packages (e.g. torch, triton)..."
                      value={envFilter}
                      onInput={(e) => setEnvFilter((e.target as HTMLInputElement).value)}
                    />
                  </div>
                )}
                {details?.env?.trim() ? (
                  <pre class="code-diff" style={{ padding: "10px" }}>
                    {filteredEnv || `No packages match “${envFilter}”.`}
                  </pre>
                ) : (
                  <TabEmpty tab="env" />
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
