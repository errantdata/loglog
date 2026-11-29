"""Comprehensive tests for LogLog's zero-API-key W&B drop-in SDK, shim, and CLI."""

from __future__ import annotations

import argparse
import dataclasses
import json
import subprocess
import sys
import time
import warnings
from pathlib import Path

import pytest

import loglog
import loglog as wandb


class _FakeScalarTensor:
    """Mimics 0-d PyTorch/NumPy/JAX scalar."""

    shape = ()

    def __init__(self, v: float) -> None:
        self._v = v

    def item(self) -> float:
        return self._v


@dataclasses.dataclass
class _TrainCfg:
    lr: float = 3e-4
    batch_size: int = 64
    layers: int = 12


def test_login_noop_and_env_vars(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("WANDB_API_KEY", "should-be-ignored")
    monkeypatch.setenv("WANDB_PROJECT", "env-proj")
    monkeypatch.setenv("WANDB_NAME", "env-run")
    monkeypatch.setenv("WANDB_RUN_GROUP", "grp-a")
    monkeypatch.setenv("WANDB_DIR", str(tmp_path))

    assert wandb.login(key="anything", relogin=True) is True
    assert wandb.run is None

    with wandb.init(save_code=False) as run:
        assert wandb.run is run
        assert run.project == "env-proj"
        assert run.name == "env-run"
        assert run.group == "grp-a"
        wandb.log({"train/loss": 2.5}, step=1)

    assert wandb.run is None
    meta = json.loads((tmp_path / ".loglog" / "env-proj" / run.id / "meta.json").read_text())
    assert meta["status"] == "finished"
    assert meta["group"] == "grp-a"


def test_disabled_mode_zero_disk_writes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("WANDB_MODE", "disabled")
    run = wandb.init(project="nope", dir=tmp_path)
    assert run.disabled is True
    wandb.log({"loss": 1.0})
    wandb.define_metric("loss", summary="min")
    wandb.alert("hi", "there")
    wandb.finish()
    assert not (tmp_path / ".loglog").exists()


def test_step_buffering_flattening_scalars_and_define_metric(tmp_path: Path) -> None:
    with wandb.init(project="buff", name="r1", dir=tmp_path, save_code=False) as run:
        wandb.define_metric("cumulative_tokens", summary="max")
        wandb.define_metric("eval/loss", step_metric="cumulative_tokens", summary="min")

        # commit=False buffers onto step 0, merged when commit=True fires
        wandb.log({"train": {"loss": _FakeScalarTensor(3.2)}}, commit=False)
        wandb.log({"cumulative_tokens": 1000, "eval": {"loss": 2.9}}, commit=True)

        wandb.log({"train/loss": 2.1, "cumulative_tokens": 2000, "eval/loss": 2.4}, commit=True)
        wandb.log({"train/loss": 2.0, "cumulative_tokens": 3000, "eval/loss": 2.6}, commit=True)

    run_dir = Path(run.dir)
    rows = [json.loads(ln) for ln in (run_dir / "metrics.jsonl").read_text().splitlines() if ln.strip()]
    assert len(rows) == 3
    assert rows[0]["_step"] == 0
    assert rows[0]["train/loss"] == pytest.approx(3.2)
    assert rows[0]["eval/loss"] == pytest.approx(2.9)
    assert rows[2]["_step"] == 2

    summary = json.loads((run_dir / "summary.json").read_text())
    assert summary["cumulative_tokens"] == pytest.approx(3000.0)
    assert summary["eval/loss"] == pytest.approx(2.4)  # summary="min"


def test_config_dict_attr_namespace_dataclass_and_allow_val_change(tmp_path: Path) -> None:
    ns = argparse.Namespace(model="gpt", seed=42)
    with wandb.init(project="cfg", dir=tmp_path, config=ns, save_code=False) as run:
        assert run.config.model == "gpt"
        assert run.config["seed"] == 42
        wandb.config.update(_TrainCfg(), allow_val_change=True)
        assert wandb.config.lr == pytest.approx(3e-4)
        with pytest.raises(ValueError):
            wandb.config.update({"seed": 99}, allow_val_change=False)
        wandb.config.update({"seed": 99}, allow_val_change=True)
        assert run.config.seed == 99

    cfg_disk = json.loads((Path(run.dir) / "config.json").read_text())
    assert cfg_disk["model"] == "gpt"
    assert cfg_disk["seed"] == 99
    assert cfg_disk["layers"] == 12


def test_resume_appends_history(tmp_path: Path) -> None:
    r1 = wandb.init(project="res", id="run12345", name="resumable", dir=tmp_path, save_code=False)
    wandb.log({"loss": 3.0}, step=1)
    wandb.log({"loss": 2.5}, step=2)
    wandb.finish()

    r2 = wandb.init(project="res", id="run12345", dir=tmp_path, resume="allow", save_code=False)
    assert r2.name == "resumable"
    wandb.log({"loss": 2.0}, step=3)
    wandb.finish()

    rows = [json.loads(ln) for ln in (Path(r1.dir) / "metrics.jsonl").read_text().splitlines()]
    assert [r["_step"] for r in rows] == [1, 2, 3]


def test_two_tier_artifacts_blob_vs_manifest(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # Lower blob threshold to 100 bytes so we exercise both tiers cleanly
    monkeypatch.setenv("LOGLOG_BLOB_MAX_MB", str(100 / (1024 * 1024)))

    small_file = tmp_path / "small.txt"
    small_file.write_text("hello loglog")
    big_file = tmp_path / "checkpoint.bin"
    big_file.write_bytes(b"X" * 512)

    with wandb.init(project="arts", dir=tmp_path, save_code=False) as run:
        small_art = wandb.Artifact("cfg-bundle", type="config", metadata={"step": 10})
        small_art.add_file(small_file)
        logged_small = run.log_artifact(small_art, aliases=["prod"])

        big_art = wandb.Artifact("ckpt-ep1", type="model")
        big_art.add_file(big_file)
        big_art.add_reference("s3://bucket/data/shard-0.parquet", name="dataset-ref")
        logged_big = run.log_artifact(big_art, aliases=["latest"])

        assert logged_small.manifest["entries"]["small.txt"]["storage"] == "blob"
        assert logged_big.manifest["entries"]["checkpoint.bin"]["storage"] == "manifest"
        assert logged_big.manifest["entries"]["dataset-ref"]["storage"] == "reference"

        # Blob file can be restored even if original is deleted
        small_file.unlink()
        used = run.use_artifact("cfg-bundle:prod")
        restored = Path(used.download(root=tmp_path / "restored"))
        assert (restored / "small.txt").read_text() == "hello loglog"


def test_foundations_full_dropin_workflow(tmp_path: Path) -> None:
    """Replays the exact wandb API surface audited in ~/git/foundations."""
    code_dir = tmp_path / "src_snap"
    code_dir.mkdir()
    (code_dir / "model.py").write_text("x = 1\n")

    ckpt_dir = tmp_path / "ckpt_ep1"
    ckpt_dir.mkdir()
    (ckpt_dir / "weights.pt").write_bytes(b"fake-weights")

    assert wandb.login(key="ignored", relogin=True) is True
    run = wandb.init(
        project="generation",
        name="mom-par-l16",
        config={"model_type": "multipole", "d_model": 2048, "lr": 3e-4},
        dir=tmp_path,
        resume="allow",
        save_code=True,
    )
    assert wandb.run is not None
    assert isinstance(wandb.run.id, str) and len(wandb.run.id) > 0
    assert wandb.run.name == "mom-par-l16"

    wandb.define_metric("cumulative_tokens", summary="max")
    wandb.define_metric("train/*", step_metric="cumulative_tokens")
    wandb.define_metric("eval/*", step_metric="cumulative_tokens")
    wandb.watch(models=[object()], log="gradients", log_freq=64, log_graph=True)

    # Parameter summary table + bar chart (exact call from foundations wrapper.py)
    param_table = wandb.Table(columns=["layer_type", "parameter_count"])
    param_table.add_data("attention", 400_000_000)
    param_table.add_data("mlp", 800_000_000)
    wandb.log(
        {
            "model_architecture/parameter_summary": param_table,
            "model_architecture/parameter_distribution": wandb.plot.bar(
                param_table, "layer_type", "parameter_count", title="Parameters by Layer Type"
            ),
            "model_architecture/flow": {"nodes": [{"id": "emb"}], "edges": [{"from": "emb", "to": "lm"}]},
            "debug/hist": wandb.Histogram([0.1, 0.2, 0.25, 0.8, 1.0], num_bins=5),
            "debug/html": wandb.Html("<b>ok</b>"),
        }
    )

    wandb.config.update({"optimizer": {"type": "muon", "lr": 3e-4}}, allow_val_change=True)
    wandb.run.summary.update({"total_params": 1_260_000_000})

    code_art = wandb.Artifact("mom-code", type="code", metadata={"run_id": wandb.run.id})
    code_art.add_dir(code_dir)
    wandb.log_artifact(code_art, aliases=["code"])

    ckpt_art = wandb.Artifact("mom-ckpt-ep1", type="model", metadata={"epoch": 1})
    ckpt_art.add_dir(ckpt_dir)
    wandb.log_artifact(ckpt_art, aliases=["checkpoint", "latest"])

    for step in range(1, 6):
        wandb.log(
            {
                "cumulative_tokens": step * 524288,
                "train/step_loss": 4.0 - 0.2 * step,
                "eval/loss": 3.8 - 0.15 * step,
                "eval/accuracy": 0.30 + 0.03 * step,
            },
            step=step,
        )

    wandb.alert(title="Eval Milestone", text="Loss < 3.1", level=wandb.AlertLevel.INFO)
    wandb.finish()

    # Verify via local read-only Api()
    api = loglog.Api(root_dir=tmp_path)
    assert "generation" in api.projects()
    runs = api.runs("generation")
    assert len(runs) == 1
    ar = runs[0]
    assert ar.summary["total_params"] == 1_260_000_000
    assert ar.config["optimizer"]["type"] == "muon"
    hist = ar.history()
    assert len(hist) == 5
    assert len(ar.logged_artifacts()) == 2
    assert (Path(run.dir) / "env.txt").exists()
    assert (Path(run.dir) / "alerts.jsonl").exists()
    media_idx = json.loads((Path(run.dir) / "media" / "index.json").read_text())
    media_types = {m["type"] for m in media_idx}
    assert {"table", "plot", "json", "histogram", "html"}.issubset(media_types)


def test_log_hot_path_latency(tmp_path: Path) -> None:
    with wandb.init(project="perf", dir=tmp_path, save_code=False):
        # Warm up
        wandb.log({"loss": 3.0, "acc": 0.1}, step=0)
        t0 = time.perf_counter()
        n = 500
        for i in range(1, n + 1):
            wandb.log({"train/loss": 3.0 / i, "train/lr": 1e-4}, step=i)
        dt_us = (time.perf_counter() - t0) * 1e6 / n
    # Non-blocking queue path should easily stay well under 200 us even on busy CI hosts
    assert dt_us < 200.0, f"Mean log() latency {dt_us:.1f} us exceeded budget"


def test_cloud_noops_warn_once() -> None:
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        wandb.sweep({"method": "grid"})
        wandb.sweep({"method": "grid"})
        wandb.agent("abc")
        wandb.require("core")
    sweep_warns = [w for w in caught if "sweep" in str(w.message)]
    assert len(sweep_warns) <= 1


def test_cli_run_shim_wandb(tmp_path: Path) -> None:
    script = tmp_path / "train_fake.py"
    script.write_text(
        "import os, wandb\n"
        "assert os.environ.get('WANDB_API_KEY'), 'dummy key should be populated'\n"
        "wandb.login()\n"
        "run = wandb.init(save_code=False)\n"
        "wandb.log({'train/loss': 1.23}, step=1)\n"
        "wandb.finish()\n"
    )
    proc = subprocess.run(
        [
            sys.executable,
            "-m",
            "loglog.cli",
            "run",
            "--shim-wandb",
            "--project",
            "shimmed",
            "--name",
            "via-cli",
            "--dir",
            str(tmp_path),
            "--",
            sys.executable,
            str(script),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    api = loglog.Api(root_dir=tmp_path)
    runs = api.runs("shimmed")
    assert len(runs) == 1
    assert runs[0].name == "via-cli"
    assert runs[0].summary["train/loss"] == pytest.approx(1.23)
