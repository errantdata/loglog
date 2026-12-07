"""Frozen immutable snapshot reports + standalone offline `.html` exporter."""

from __future__ import annotations

import hashlib
import json
import time
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from loglog.storage.layout import atomic_write_json, atomic_write_text, read_json_safe
from loglog.storage.scanner import RunStore

STATIC_DIR = Path(__file__).resolve().parent.parent / "server" / "static"
REPORT_TEMPLATE_PATH = STATIC_DIR / "report_template.html"
REPORT_PAYLOAD_SENTINEL = "/*__LOGLOG_REPORT_PAYLOAD__*/null"


def _escape_json_for_html_script(payload: Any) -> str:
    """Safely serialize JSON for inline `<script>` injection without closing-tag breakouts."""
    raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
    return (
        raw.replace("</", "<\\/")
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    )


def _fallback_report_html(title: str, payload: dict[str, Any]) -> str:
    """Minimal built-in fallback HTML when `report_template.html` hasn't been compiled yet."""
    safe_json = _escape_json_for_html_script(payload)
    safe_title = title.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>{safe_title} — LogLog Frozen Report</title>
<style>
  body {{ margin:0; padding:24px; background:#0d1117; color:#e6edf3; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }}
  .wrap {{ max-width:1100px; margin:0 auto; }}
  pre {{ background:#161b22; border:1px solid #30363d; border-radius:8px; padding:12px; overflow:auto; font-size:12px; }}
</style>
</head>
<body>
<div class="wrap">
  <h1>{safe_title}</h1>
  <p>Frozen LogLog report payload (build frontend with Vite to embed interactive uPlot viewer).</p>
  <pre id="out"></pre>
</div>
<script>
window.__LOGLOG_REPORT__ = {safe_json};
document.getElementById("out").textContent = JSON.stringify(window.__LOGLOG_REPORT__.meta, null, 2);
</script>
</body>
</html>
"""


def render_standalone_report_html(payload: dict[str, Any]) -> str:
    """Inject frozen report JSON payload into the pre-built single-file Vite template."""
    title = str(payload.get("meta", {}).get("title") or "LogLog Report")
    if REPORT_TEMPLATE_PATH.is_file():
        template = REPORT_TEMPLATE_PATH.read_text(encoding="utf-8")
        safe_json = _escape_json_for_html_script(payload)
        safe_title = title.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        html = template.replace("__LOGLOG_REPORT_TITLE__", safe_title)
        if REPORT_PAYLOAD_SENTINEL in html:
            html = html.replace(REPORT_PAYLOAD_SENTINEL, safe_json, 1)
        else:
            inject = f"<script>window.__LOGLOG_REPORT__={safe_json};</script>"
            html = html.replace("</head>", inject + "</head>", 1)
        return html
    return _fallback_report_html(title, payload)


def build_default_panels(metrics: Sequence[str], baseline_run_key: str | None) -> list[dict[str, Any]]:
    """Generate a smart `:6007`-inspired default panel layout from available metrics."""
    mset = set(metrics)
    panels: list[dict[str, Any]] = []
    idx = 0

    def _add(
        title: str,
        panel_metrics: list[str],
        *,
        kind: str = "line",
        col_span: int = 12,
        height: int = 280,
        y_scale: str = "inherit",
        unit: str = "auto",
        zero_line: bool = False,
        subtitle: str = "",
    ) -> None:
        nonlocal idx
        idx += 1
        panels.append(
            {
                "id": f"panel-{idx}",
                "title": title,
                "subtitle": subtitle,
                "kind": kind,
                "metrics": panel_metrics,
                "colSpan": col_span,
                "height": height,
                "yScale": y_scale,
                "unit": unit,
                "zeroLine": zero_line,
            }
        )

    eval_loss = next((m for m in ("eval/loss", "val/loss", "eval_loss") if m in mset), None)
    eval_acc = next((m for m in ("eval/accuracy", "eval/acc", "val/accuracy") if m in mset), None)
    train_loss = next((m for m in ("train/step_loss", "train/loss_step", "train/loss", "loss") if m in mset), None)

    if eval_loss:
        _add("Held-Out Eval Loss", [eval_loss], col_span=12, height=320, y_scale="inherit", unit="nats")
    if eval_acc and eval_loss:
        _add("Held-Out Eval Accuracy", [eval_acc], col_span=6, height=260, y_scale="linear", unit="pct", subtitle="Higher is better")
        _add(
            "Matched-X Eval Loss Delta (Δ)",
            [eval_loss],
            kind="delta",
            col_span=6,
            height=260,
            y_scale="linear",
            unit="delta",
            zero_line=True,
            subtitle="run − baseline · below 0 = lower loss than baseline",
        )
    elif eval_loss:
        _add(
            "Matched-X Eval Loss Delta (Δ)",
            [eval_loss],
            kind="delta",
            col_span=12,
            height=260,
            y_scale="linear",
            unit="delta",
            zero_line=True,
            subtitle="run − baseline · below 0 = lower loss than baseline",
        )
    if train_loss:
        _add("Train Step Loss", [train_loss], col_span=12, height=240, y_scale="inherit", unit="nats")

    if not panels:
        for m in list(metrics)[:6]:
            _add(m, [m], col_span=6 if len(metrics) > 1 else 12, height=250)
    return panels


def freeze_report(
    store: RunStore,
    *,
    title: str,
    description: str = "",
    markdown: str = "",
    blocks: list[dict[str, Any]] | None = None,
    run_keys: Sequence[str] | None = None,
    panels: list[dict[str, Any]] | None = None,
    view_settings: dict[str, Any] | None = None,
    max_step: int | None = None,
    max_points: int = 2000,
    include_code_diffs: bool = True,
    include_artifacts: bool = True,
    output_html_path: Path | None = None,
) -> dict[str, Any]:
    """Capture an immutable frozen report bundle + standalone self-contained `.html`."""
    all_runs = store.list_runs_metadata(refresh=True)
    if run_keys:
        wanted = set(run_keys)
        selected_runs = [r for r in all_runs if r["run_key"] in wanted or r["id"] in wanted or r["name"] in wanted]
    else:
        selected_runs = all_runs

    selected_keys = [r["run_key"] for r in selected_runs]
    raw_scalars = store.get_scalars(run_keys=selected_keys, max_points=max_points, refresh=False)

    # Apply immutable step cutoff if requested
    frozen_scalars: dict[str, dict[str, list[list[float]]]] = {}
    frozen_step_bounds: dict[str, int] = {}
    all_metric_names: set[str] = set()
    for rk, mdict in raw_scalars.items():
        rk_out: dict[str, list[list[float]]] = {}
        max_seen = 0
        for m, pts in mdict.items():
            filtered = [p for p in pts if max_step is None or p[0] <= max_step]
            if filtered:
                rk_out[m] = filtered
                all_metric_names.add(m)
                if int(filtered[-1][0]) > max_seen:
                    max_seen = int(filtered[-1][0])
        frozen_scalars[rk] = rk_out
        frozen_step_bounds[rk] = max_seen

    # Also update each run's frozen summary snapshot at the cutoff
    frozen_runs: list[dict[str, Any]] = []
    alerts_by_run: dict[str, list[dict[str, Any]]] = {}
    code_patches: dict[str, str] = {}
    artifacts_by_run: dict[str, list[dict[str, Any]]] = {}
    media_tables_by_run: dict[str, list[dict[str, Any]]] = {}

    for rmeta in selected_runs:
        rk = rmeta["run_key"]
        run_obj = store.get_run(rk)
        frozen_summary = dict(rmeta.get("summary") or {})
        for m, pts in frozen_scalars.get(rk, {}).items():
            if pts:
                frozen_summary[m] = pts[-1][2]
        frozen_meta = {
            **rmeta,
            "summary": frozen_summary,
            "frozen_max_step": frozen_step_bounds.get(rk, rmeta.get("last_step", 0)),
        }
        frozen_runs.append(frozen_meta)

        if run_obj is not None:
            alerts_by_run[rk] = [
                a for a in run_obj.alerts if max_step is None or int(a.get("step", 0)) <= max_step
            ]
            if include_code_diffs and (run_obj.run_dir / "code.patch").exists():
                code_patches[rk] = (run_obj.run_dir / "code.patch").read_text(encoding="utf-8", errors="replace")[:200_000]
            if include_artifacts:
                artifacts_by_run[rk] = list(run_obj.artifacts)
            # Inline small JSON tables/plots (<100KB each, up to 10 per run)
            embedded_media: list[dict[str, Any]] = []
            for item in run_obj.media[:10]:
                if item.get("type") in ("table", "plot"):
                    fp = run_obj.run_dir / "media" / str(item.get("file", ""))
                    if fp.is_file() and fp.stat().st_size <= 100_000:
                        data = read_json_safe(fp)
                        if data is not None:
                            embedded_media.append({**item, "data": data})
            if embedded_media:
                media_tables_by_run[rk] = embedded_media

    # Accept a run key, ID or name for the baseline (same as `run_keys`), stored as the run key.
    requested_baseline = (view_settings or {}).get("baselineRunKey")
    baseline_key = next(
        (
            r["run_key"]
            for r in selected_runs
            if requested_baseline in (r["run_key"], r["id"], r["name"])
        ),
        selected_keys[0] if selected_keys else None,
    )
    if view_settings is not None and "baselineRunKey" in view_settings:
        view_settings = {**view_settings, "baselineRunKey": baseline_key}
    resolved_panels = panels if panels is not None else build_default_panels(sorted(all_metric_names), baseline_key)
    cfg_diff = store.config_diff(run_keys=selected_keys, only_diff=False) if selected_keys else {"runs": [], "rows": [], "total_keys": 0, "identical_hidden": 0}

    created_at = time.time()
    resolved_blocks = blocks
    if resolved_blocks is None:
        resolved_blocks = []
        if markdown.strip():
            resolved_blocks.append({"id": "blk-md-1", "type": "markdown", "content": markdown})
        resolved_blocks.append({"id": "blk-kpi", "type": "kpi_strip"})
        for p in resolved_panels:
            resolved_blocks.append({"id": f"blk-{p['id']}", "type": "panel", "panel": p})
        if cfg_diff["rows"]:
            resolved_blocks.append({"id": "blk-cfg", "type": "config_diff", "onlyDiff": True})
        if include_code_diffs and any(code_patches.values()):
            resolved_blocks.append({"id": "blk-code", "type": "code_diff"})
        if include_artifacts and any(artifacts_by_run.values()):
            resolved_blocks.append({"id": "blk-art", "type": "artifacts"})

    payload: dict[str, Any] = {
        "schema_version": 1,
        "meta": {
            "title": title,
            "description": description,
            "created_at": created_at,
            "max_step": max_step,
            "run_count": len(frozen_runs),
            "hash": "",
        },
        "view": {
            "xMode": "tokens" if any("tokens" in m for m in all_metric_names) else "step",
            "xMetric": next((m for m in ("cumulative_tokens", "train/cumulative_tokens", "tokens", "progress/tokens_billions") if m in all_metric_names), None),
            "logX": True,
            "logY": True,
            "smoothAlpha": 0.0,
            "baselineRunKey": baseline_key,
            **(view_settings or {}),
        },
        "blocks": resolved_blocks,
        "panels": resolved_panels,
        "runs": frozen_runs,
        "scalars": frozen_scalars,
        "alerts": alerts_by_run,
        "config_diff": cfg_diff,
        "code_patches": code_patches,
        "artifacts": artifacts_by_run,
        "media": media_tables_by_run,
    }

    digest = hashlib.sha256(
        json.dumps({"title": title, "created_at": created_at, "runs": selected_keys, "blocks": resolved_blocks}, sort_keys=True).encode("utf-8")
    ).hexdigest()[:10]
    payload["meta"]["hash"] = digest

    report_dir = store.state_dir / "reports" / digest
    report_dir.mkdir(parents=True, exist_ok=True)
    json_path = report_dir / "report.json"
    html_path = report_dir / "report.html"

    atomic_write_json(json_path, payload, indent=2)
    html_text = render_standalone_report_html(payload)
    atomic_write_text(html_path, html_text)

    if output_html_path is not None:
        out = Path(output_html_path).expanduser().resolve()
        atomic_write_text(out, html_text)

    rec = store.index.upsert_report(
        report_hash=digest,
        title=title,
        description=description,
        report_dir=str(report_dir),
        html_path=str(html_path),
        run_keys=selected_keys,
        created_at=created_at,
    )
    return {
        **rec,
        "permalink": f"/r/{digest}",
        "download_url": f"/api/reports/{digest}/download",
        "html_bytes": len(html_text.encode("utf-8")),
    }
