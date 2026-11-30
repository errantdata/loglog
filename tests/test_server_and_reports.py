"""Tests for unified storage, FastAPI server endpoints, saved views, and frozen reports."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

from fastapi.testclient import TestClient

import loglog as wandb
from loglog.server.app import create_app
from loglog.storage.tfevents import encode_scalar_event


def _seed_mixed_workspace(tmp_path: Path) -> tuple[Path, Path]:
    ll_root = tmp_path / "exp"
    tb_root = tmp_path / "tb_logs"
    (tb_root / "tb_baseline").mkdir(parents=True)

    # Create two LogLog runs with differing configs and patches
    with wandb.init(
        project="scale",
        id="runA",
        name="MoM-A",
        dir=ll_root,
        config={"lr": 3e-4, "layers": 24, "shared": True},
        save_code=False,
    ) as r:
        for s in range(1, 11):
            wandb.log(
                {
                    "eval/loss": 3.5 - 0.1 * s,
                    "eval/accuracy": 0.30 + 0.02 * s,
                    "cumulative_tokens": s * 500_000,
                },
                step=s,
            )
        wandb.alert("LR Drop", "Cosine decay started", level="INFO")
        (Path(r.dir) / "code.patch").write_text("# commit: aaa\n+lr = 3e-4\n", encoding="utf-8")

    with wandb.init(
        project="scale",
        id="runB",
        name="MoM-B",
        dir=ll_root,
        config={"lr": 6e-4, "layers": 24, "shared": True},
        save_code=False,
    ) as r:
        for s in range(1, 11):
            wandb.log(
                {
                    "eval/loss": 3.6 - 0.09 * s,
                    "eval/accuracy": 0.29 + 0.018 * s,
                    "cumulative_tokens": s * 500_000,
                },
                step=s,
            )
        (Path(r.dir) / "code.patch").write_text("# commit: bbb\n+lr = 6e-4\n", encoding="utf-8")

    # Create one raw TensorBoard tfevents run alongside them
    tb_file = tb_root / "tb_baseline" / "events.out.tfevents.1700000100.host.1.0"
    payload = b"".join(
        encode_scalar_event(step=s, wall_time=1000.0 + s * 10, scalars={"eval/loss": 3.7 - 0.08 * s})
        for s in range(1, 11)
    )
    tb_file.write_bytes(payload)

    return ll_root / ".loglog", tb_root


def test_server_side_by_side_api_and_views(tmp_path: Path) -> None:
    ll_dir, tb_dir = _seed_mixed_workspace(tmp_path)
    app = create_app(roots=[ll_dir, tb_dir], state_dir=tmp_path / "state")
    client = TestClient(app)

    # Health & SPA
    assert client.get("/api/health").status_code == 200
    idx_resp = client.get("/")
    assert idx_resp.status_code == 200
    assert "LogLog" in idx_resp.text

    # Unified runs list contains BOTH LogLog and TensorBoard runs
    runs_resp = client.get("/api/runs").json()
    sources = {r["source"] for r in runs_resp["runs"]}
    assert sources == {"loglog", "tfevents"}
    assert len(runs_resp["runs"]) == 3

    # Scalars endpoint
    sc = client.get("/api/scalars?metrics=eval/loss").json()
    assert len(sc["scalars"]) == 3
    for rk, mdict in sc["scalars"].items():
        assert len(mdict["eval/loss"]) == 10

    # Diff-only config hides shared identical keys (`layers`, `shared`) and keeps `lr`
    cfg = client.get("/api/config-diff?runs=scale/runA,scale/runB&only_diff=true").json()
    assert [r["key"] for r in cfg["rows"]] == ["lr"]
    assert cfg["identical_hidden"] == 2

    # Code diff between runA and runB
    cd = client.get("/api/code-diff?run_a=scale/runA&run_b=scale/runB").json()
    assert "-+lr = 3e-4" in cd["diff"]
    assert "++lr = 6e-4" in cd["diff"]

    # Path traversal blocked on media endpoint
    bad_media = client.get("/api/run/media?run_key=scale/runA&file=../../meta.json")
    assert bad_media.status_code == 400

    # Saved views CRUD
    sv = client.post(
        "/api/views",
        json={"name": "Scaling View", "config": {"xMode": "tokens", "logX": True, "panels": []}},
    ).json()["view"]
    views = client.get("/api/views").json()["views"]
    assert any(v["id"] == sv["id"] and v["name"] == "Scaling View" for v in views)
    assert client.delete(f"/api/views/{sv['id']}").status_code == 200


def test_frozen_report_immutability_permalink_and_offline_html(tmp_path: Path) -> None:
    ll_dir, tb_dir = _seed_mixed_workspace(tmp_path)
    state_dir = tmp_path / "state"
    app = create_app(roots=[ll_dir, tb_dir], state_dir=state_dir)
    client = TestClient(app)

    # Freeze report capped at max_step=5
    created = client.post(
        "/api/reports",
        json={
            "title": "Immutable Scaling Snapshot",
            "markdown": "## Key Result\n\nFrozen at step 5.",
            "run_keys": ["scale/runA", "tb:tb_logs/tb_baseline"],
            "max_step": 5,
        },
    ).json()["report"]
    rhash = created["hash"]
    assert created["permalink"] == f"/r/{rhash}"

    # Mutate live runA by appending step 20 AFTER report freeze
    with wandb.init(project="scale", id="runA", dir=ll_dir.parent, resume="allow", save_code=False):
        wandb.log({"eval/loss": 1.11}, step=20)

    # Frozen report MUST remain strictly capped at step <= 5!
    rep_json = client.get(f"/api/reports/{rhash}").json()
    run_a_pts = rep_json["scalars"]["scale/runA"]["eval/loss"]
    assert max(p[0] for p in run_a_pts) == 5

    # Standalone HTML permalink & download
    html_resp = client.get(f"/r/{rhash}")
    assert html_resp.status_code == 200
    assert "Immutable Scaling Snapshot" in html_resp.text
    assert "window.__LOGLOG_REPORT__" in html_resp.text
    # Ensure report template compiled with Vite singlefile (contains uPlot / Preact inline, no external CDN)
    assert "cdn.jsdelivr" not in html_resp.text
    assert "unpkg.com" not in html_resp.text
    assert len(html_resp.text) > 50_000

    dl_resp = client.get(f"/api/reports/{rhash}/download")
    assert dl_resp.status_code == 200
    assert "attachment" in dl_resp.headers.get("content-disposition", "")

    # Delete SQLite index and verify /r/<hash> and /api/reports rebuild seamlessly from disk!
    (state_dir / "index.sqlite").unlink()
    app2 = create_app(roots=[ll_dir, tb_dir], state_dir=state_dir)
    client2 = TestClient(app2)
    assert client2.get(f"/r/{rhash}").status_code == 200
    assert any(r["hash"] == rhash for r in client2.get("/api/reports").json()["reports"])


def test_cli_freeze_standalone_html(tmp_path: Path) -> None:
    ll_dir, tb_dir = _seed_mixed_workspace(tmp_path)
    out_html = tmp_path / "shareable.html"
    proc = subprocess.run(
        [
            sys.executable,
            "-m",
            "loglog.cli",
            "freeze",
            str(ll_dir),
            str(tb_dir),
            "--title",
            "CLI Exported Report",
            "--max-step",
            "6",
            "--state-dir",
            str(tmp_path / "cli_state"),
            "-o",
            str(out_html),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    assert out_html.is_file()
    content = out_html.read_text(encoding="utf-8")
    assert "CLI Exported Report" in content
    assert '"max_step":6' in content


def test_freeze_baseline_accepts_run_name(tmp_path: Path) -> None:
    """`--baseline` / baselineRunKey may be a run name or ID; it is stored as the run key."""
    from loglog.storage.reports import freeze_report
    from loglog.storage.scanner import RunStore

    ll_dir, tb_dir = _seed_mixed_workspace(tmp_path)
    store = RunStore(roots=[ll_dir, tb_dir], state_dir=tmp_path / "state")
    for requested in ("MoM-B", "runB", "scale/runB"):
        res = freeze_report(store, title=f"baseline {requested}", view_settings={"baselineRunKey": requested})
        payload = json.loads((Path(res["report_dir"]) / "report.json").read_text(encoding="utf-8"))
        assert payload["view"]["baselineRunKey"] == "scale/runB", requested
