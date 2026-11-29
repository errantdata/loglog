"""Core Run and DisabledRun implementations with W&B Tier-1 API parity."""

from __future__ import annotations

import atexit
import fnmatch
import glob as glob_mod
import math
import os
import shutil
import signal
import sys
import threading
import time
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Any

from loglog.sdk.capture import capture_env_freeze, capture_git_snapshot, capture_host_info
from loglog.sdk.config import Config
from loglog.sdk.summary import Summary
from loglog.sdk.telemetry import SystemTelemetryCollector
from loglog.sdk.types import AlertLevel, Artifact, CustomChart, Histogram, Html, Image, Table
from loglog.sdk.writer import BackgroundWriter
from loglog.storage.layout import (
    BlobStore,
    RunPaths,
    atomic_write_json,
    generate_run_id,
    json_sanitize,
    read_json_safe,
    resolve_root_dir,
    sanitize_segment,
)
from loglog.storage.reader import compact_jsonl_to_parquet


def _extract_scalar(val: Any) -> float | None:
    """Fast extraction of Python/NumPy/PyTorch/JAX scalar to finite float, else None."""
    t = type(val)
    if t is float:
        return None if (math.isnan(val) or math.isinf(val)) else val
    if t is int:
        return float(val)
    if t is bool:
        return 1.0 if val else 0.0
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        fv = float(val)
        return None if (math.isnan(fv) or math.isinf(fv)) else fv
    # 0-d PyTorch / NumPy / JAX scalar
    item_fn = getattr(val, "item", None)
    if item_fn is not None and callable(item_fn):
        shape = getattr(val, "shape", ())
        if shape == () or shape == (1,):
            try:
                raw = item_fn()
                if isinstance(raw, bool):
                    return 1.0 if raw else 0.0
                if isinstance(raw, (int, float)):
                    fv = float(raw)
                    return None if (math.isnan(fv) or math.isinf(fv)) else fv
            except Exception:
                return None
    return None


def _is_media_object(val: Any) -> bool:
    return isinstance(val, (Table, Image, Html, Histogram, CustomChart))


def _flatten_log_dict(
    data: Mapping[str, Any],
    prefix: str = "",
    scalars_out: dict[str, float] | None = None,
    media_out: dict[str, Any] | None = None,
) -> tuple[dict[str, float], dict[str, Any]]:
    """Flatten nested metric dicts into `scalars_out` and non-scalar media/objects into `media_out`."""
    if scalars_out is None:
        scalars_out = {}
    if media_out is None:
        media_out = {}
    for k, v in data.items():
        if v is None:
            continue
        key = f"{prefix}/{k}" if prefix else str(k)
        sc = _extract_scalar(v)
        if sc is not None:
            scalars_out[key] = sc
        elif _is_media_object(v):
            media_out[key] = v
        elif isinstance(v, Mapping):
            # If the dict contains lists of dicts (e.g. graph {"nodes": [...], "edges": [...]}),
            # treat as structured JSON media rather than dropping it.
            has_non_mapping_complex = any(isinstance(sub, (list, tuple)) for sub in v.values())
            if has_non_mapping_complex and not any(_extract_scalar(sub) is not None for sub in v.values()):
                media_out[key] = v
            else:
                _flatten_log_dict(v, prefix=key, scalars_out=scalars_out, media_out=media_out)
        elif isinstance(v, (str, list, tuple)):
            media_out[key] = v
    return scalars_out, media_out


class DisabledRun:
    """Zero-overhead drop-in stub for `mode='disabled'` or non-zero distributed ranks."""

    disabled = True

    def __init__(
        self,
        project: str | None = None,
        name: str | None = None,
        id: str | None = None,
        group: str | None = None,
        job_type: str | None = None,
        tags: Sequence[str] | None = None,
        notes: str | None = None,
        config: Any = None,
        dir: str | os.PathLike[str] | None = None,
        entity: str | None = None,
        **kwargs: Any,
    ) -> None:
        self.id = id or "disabled"
        self.name = name or "disabled"
        self.project = project or "default"
        self.entity = entity or "local"
        self.group = group
        self.job_type = job_type
        self.tags = tuple(tags or ())
        self.notes = notes or ""
        self.dir = str(dir or ".")
        self.url = ""
        self.mode = "disabled"
        self.step = 0
        self.start_time = time.time()
        self.config = Config(config)
        self.summary = Summary()
        self._finished = False

    def log(self, data: Mapping[str, Any], step: int | None = None, commit: bool | None = None, sync: bool | None = None) -> None:
        return

    def define_metric(self, name: str, **kwargs: Any) -> dict[str, Any]:
        return {"name": name, **kwargs}

    def log_code(self, root: str | os.PathLike[str] = ".", **kwargs: Any) -> None:
        return

    def log_artifact(self, artifact_or_path: Any, name: str | None = None, type: str | None = None, aliases: Sequence[str] | None = None, tags: Sequence[str] | None = None) -> Artifact:
        if isinstance(artifact_or_path, Artifact):
            return artifact_or_path
        return Artifact(name=name or "disabled", type=type or "dataset")

    def use_artifact(self, artifact_or_name: Any, type: str | None = None, aliases: Sequence[str] | None = None, use_as: str | None = None) -> Artifact:
        if isinstance(artifact_or_name, Artifact):
            return artifact_or_name
        return Artifact(name=str(artifact_or_name).split(":")[0], type=type or "dataset")

    def save(self, glob_str: str | None = None, base_path: str | None = None, policy: str = "live") -> list[str]:
        return []

    def alert(self, title: str, text: str, level: AlertLevel | str | None = None, wait_duration: int = 300) -> None:
        return

    def watch(self, models: Any, **kwargs: Any) -> None:
        return

    def unwatch(self, models: Any = None) -> None:
        return

    def mark_preempting(self) -> None:
        return

    def _label(self, **kwargs: Any) -> None:
        return

    def finish(self, exit_code: int | None = 0, quiet: bool | None = None) -> None:
        self._finished = True

    def __enter__(self) -> DisabledRun:
        return self

    def __exit__(self, exc_type: Any, exc_val: Any, exc_tb: Any) -> bool:
        self.finish(exit_code=1 if exc_type is not None else 0)
        return False


class Run:
    """Active local-first LogLog training run."""

    disabled = False

    def __init__(
        self,
        project: str | None = None,
        name: str | None = None,
        id: str | None = None,
        group: str | None = None,
        job_type: str | None = None,
        tags: Sequence[str] | None = None,
        notes: str | None = None,
        config: Any = None,
        dir: str | os.PathLike[str] | None = None,
        entity: str | None = None,
        mode: str = "local",
        resume: bool | str | None = None,
        save_code: bool | None = True,
        sync_tensorboard: bool | None = False,
        telemetry: bool | float | None = None,
        on_finish: Callable[[Run], None] | None = None,
        **kwargs: Any,
    ) -> None:
        self._on_finish = on_finish
        self._lock = threading.RLock()
        self._finished = False

        self.project = (
            project
            or os.environ.get("LOGLOG_PROJECT")
            or os.environ.get("WANDB_PROJECT")
            or "default"
        )
        self.entity = entity or os.environ.get("LOGLOG_ENTITY") or os.environ.get("WANDB_ENTITY") or "local"
        self.group = group or os.environ.get("LOGLOG_RUN_GROUP") or os.environ.get("WANDB_RUN_GROUP")
        self.job_type = job_type or os.environ.get("LOGLOG_JOB_TYPE") or os.environ.get("WANDB_JOB_TYPE")
        self.mode = mode
        self.notes = notes or os.environ.get("LOGLOG_NOTES") or os.environ.get("WANDB_NOTES") or ""
        self.tags = tuple(str(t) for t in (tags or ()))
        self.sync_tensorboard = bool(sync_tensorboard)

        self.root_dir = resolve_root_dir(dir)
        self.id = str(id) if id else (os.environ.get("LOGLOG_RUN_ID") or os.environ.get("WANDB_RUN_ID") or generate_run_id())
        self.paths = RunPaths(self.root_dir, self.project, self.id)
        self.blob_store = BlobStore(self.root_dir)

        resumed = False
        existing_meta: dict[str, Any] = {}
        existing_config: dict[str, Any] = {}
        existing_summary: dict[str, Any] = {}

        if resume in (True, "allow", "must", "auto") and self.paths.meta_file.exists():
            resumed = True
            existing_meta = read_json_safe(self.paths.meta_file, {}) or {}
            existing_config = read_json_safe(self.paths.config_file, {}) or {}
            existing_summary = read_json_safe(self.paths.summary_file, {}) or {}
        elif resume == "must" and not self.paths.meta_file.exists():
            raise ValueError(f"Cannot resume run id={self.id!r}: {self.paths.run_dir} does not exist")
        elif resume == "never" and self.paths.meta_file.exists():
            raise ValueError(f"Run id={self.id!r} already exists and resume='never'")

        self.name = (
            name
            or existing_meta.get("name")
            or os.environ.get("LOGLOG_NAME")
            or os.environ.get("WANDB_NAME")
            or self.id
        )
        self.dir = str(self.paths.run_dir)
        self.start_time = float(existing_meta.get("created_at") or time.time())
        self.url = f"http://127.0.0.1:6060/?run={sanitize_segment(self.project)}/{sanitize_segment(self.id)}"

        self.paths.ensure_dirs()

        # Metric definitions (`define_metric`)
        self._metric_defs: list[dict[str, Any]] = list(existing_meta.get("metric_defs") or [])
        self._summary_mode_cache: dict[str, str | None] = {}

        # Step tracking
        self._step: int = int(existing_meta.get("last_step", -1))
        self._has_committed: bool = resumed and self._step >= 0
        self._buffer_step: int | None = None
        self._step_buffer: dict[str, float] = {}
        self._media_counter = int(existing_meta.get("media_count", 0))
        self._media_manifest: list[dict[str, Any]] = read_json_safe(self.paths.media_dir / "index.json", []) or []
        self._artifacts: list[dict[str, Any]] = read_json_safe(self.paths.artifacts_file, []) or []
        self._alert_last_sent: dict[str, float] = {}

        # Background writer
        self._writer = BackgroundWriter(self.paths)

        # Config and summary backed by background writer
        self.config = Config(existing_config, on_change=self._writer.enqueue_config)
        if config is not None:
            self.config.update(config, allow_val_change=True)
        else:
            self._writer.enqueue_config(self.config.as_dict())

        self.summary = Summary(existing_summary, on_change=self._writer.enqueue_summary)
        if not existing_summary:
            self._writer.enqueue_summary(self.summary.as_dict())

        # Metadata
        host_info = capture_host_info()
        self._meta: dict[str, Any] = {
            **existing_meta,
            "id": self.id,
            "project": self.project,
            "entity": self.entity,
            "name": self.name,
            "group": self.group,
            "job_type": self.job_type,
            "tags": list(self.tags),
            "notes": self.notes,
            "mode": self.mode,
            "status": "running",
            "resumed": resumed,
            "sync_tensorboard": self.sync_tensorboard,
            "created_at": self.start_time,
            "updated_at": time.time(),
            "last_step": max(0, self._step),
            "metric_defs": self._metric_defs,
            "host_info": host_info,
        }
        atomic_write_json(self.paths.meta_file, self._meta)

        # Async background capture of git code snapshot + env freeze (never blocks training startup)
        self._capture_thread: threading.Thread | None = None
        should_save_code = True if save_code is None else bool(save_code)
        if not resumed or not self.paths.code_patch_file.exists():
            self._capture_thread = threading.Thread(
                target=self._capture_background_metadata,
                args=(should_save_code,),
                name=f"loglog-capture-{self.id}",
                daemon=True,
            )
            self._capture_thread.start()

        # Optional system telemetry thread
        self._telemetry: SystemTelemetryCollector | None = None
        env_tel = os.environ.get("LOGLOG_TELEMETRY", "").strip().lower()
        use_tel = telemetry if telemetry is not None else (env_tel in ("1", "true", "yes", "on"))
        if use_tel:
            interval = float(use_tel) if isinstance(use_tel, (int, float)) and not isinstance(use_tel, bool) else 5.0
            self._telemetry = SystemTelemetryCollector(self._emit_telemetry, interval_sec=interval)
            self._telemetry.start()

        # Lifecycle hooks: atexit + SIGINT / SIGTERM
        self._prev_sigint: Any = None
        self._prev_sigterm: Any = None
        self._signals_installed = False
        atexit.register(self._atexit_finish)
        self._install_signal_handlers()

    @property
    def step(self) -> int:
        return max(0, self._step)

    def _capture_background_metadata(self, save_code: bool) -> None:
        try:
            env_txt = capture_env_freeze()
            self._writer.enqueue_text_file(self.paths.env_file, env_txt)
        except Exception:
            pass
        if save_code:
            try:
                include_untracked = os.environ.get("LOGLOG_SAVE_UNTRACKED", "").lower() in ("1", "true", "yes")
                git_info, patch = capture_git_snapshot(include_untracked=include_untracked)
                with self._lock:
                    self._meta["git"] = git_info
                    self._writer.enqueue_meta(dict(self._meta))
                if patch:
                    self._writer.enqueue_text_file(self.paths.code_patch_file, patch)
            except Exception:
                pass

    def _emit_telemetry(self, sample: dict[str, float]) -> None:
        if self._finished:
            return
        with self._lock:
            row: dict[str, Any] = {
                "_step": max(0, self._step),
                "_timestamp": time.time(),
            }
            for k, v in sample.items():
                row[k] = v
                self.summary.record_scalar(k, v, mode=self._get_summary_mode(k))
            self._writer.enqueue_metric_row(row)

    def _install_signal_handlers(self) -> None:
        if threading.current_thread() is not threading.main_thread():
            return
        try:
            self._prev_sigint = signal.getsignal(signal.SIGINT)
            self._prev_sigterm = signal.getsignal(signal.SIGTERM)
            signal.signal(signal.SIGINT, self._handle_signal)
            signal.signal(signal.SIGTERM, self._handle_signal)
            self._signals_installed = True
        except Exception:
            self._signals_installed = False

    def _restore_signal_handlers(self) -> None:
        if not self._signals_installed or threading.current_thread() is not threading.main_thread():
            return
        try:
            if signal.getsignal(signal.SIGINT) == self._handle_signal and self._prev_sigint is not None:
                signal.signal(signal.SIGINT, self._prev_sigint)
            if signal.getsignal(signal.SIGTERM) == self._handle_signal and self._prev_sigterm is not None:
                signal.signal(signal.SIGTERM, self._prev_sigterm)
        except Exception:
            pass
        self._signals_installed = False

    def _handle_signal(self, signum: int, frame: Any) -> None:
        prev = self._prev_sigint if signum == signal.SIGINT else self._prev_sigterm
        try:
            self.finish(exit_code=128 + signum, status="interrupted")
        except Exception:
            pass
        if callable(prev):
            prev(signum, frame)
        elif signum == signal.SIGINT:
            raise KeyboardInterrupt()
        else:
            sys.exit(128 + signum)

    def _atexit_finish(self) -> None:
        if not self._finished:
            try:
                self.finish(exit_code=0)
            except Exception:
                pass

    def _get_summary_mode(self, key: str) -> str | None:
        if key in self._summary_mode_cache:
            return self._summary_mode_cache[key]
        mode: str | None = None
        for d in self._metric_defs:
            pat = d.get("name", "")
            if pat == key or fnmatch.fnmatch(key, pat):
                if d.get("summary"):
                    mode = str(d["summary"])
        self._summary_mode_cache[key] = mode
        return mode

    def define_metric(
        self,
        name: str,
        step_metric: str | None = None,
        step_sync: bool | None = None,
        hidden: bool | None = None,
        summary: str | None = None,
        goal: str | None = None,
        overwrite: bool | None = None,
    ) -> dict[str, Any]:
        entry: dict[str, Any] = {"name": str(name)}
        if step_metric is not None:
            entry["step_metric"] = str(step_metric)
        if step_sync is not None:
            entry["step_sync"] = bool(step_sync)
        if hidden is not None:
            entry["hidden"] = bool(hidden)
        if summary is not None:
            entry["summary"] = str(summary)
        if goal is not None:
            entry["goal"] = str(goal)

        with self._lock:
            existing_idx = next((i for i, d in enumerate(self._metric_defs) if d.get("name") == entry["name"]), None)
            if existing_idx is not None:
                if overwrite is False:
                    return dict(self._metric_defs[existing_idx])
                self._metric_defs[existing_idx] = {**self._metric_defs[existing_idx], **entry}
            else:
                self._metric_defs.append(entry)
            self._summary_mode_cache.clear()
            self._meta["metric_defs"] = list(self._metric_defs)
            self._meta["updated_at"] = time.time()
            self._writer.enqueue_meta(dict(self._meta))
        return entry

    def _persist_media(self, step: int, media: dict[str, Any]) -> None:
        if not media:
            return
        for key, obj in media.items():
            self._media_counter += 1
            safe_k = sanitize_segment(key.replace("/", "_"), "item")
            base_name = f"{step:07d}_{self._media_counter:04d}_{safe_k}"
            rec: dict[str, Any] = {
                "key": key,
                "step": step,
                "timestamp": time.time(),
            }
            if isinstance(obj, Table):
                fname = f"{base_name}.table.json"
                self._writer.enqueue_json_file(self.paths.media_dir / fname, obj.to_dict())
                rec.update({"type": "table", "file": fname, "rows": len(obj.data), "columns": obj.columns})
            elif isinstance(obj, CustomChart):
                fname = f"{base_name}.plot.json"
                self._writer.enqueue_json_file(self.paths.media_dir / fname, obj.to_dict())
                rec.update({"type": "plot", "chart_type": obj.chart_type, "title": obj.title, "file": fname})
            elif isinstance(obj, Histogram):
                fname = f"{base_name}.hist.json"
                self._writer.enqueue_json_file(self.paths.media_dir / fname, obj.to_dict())
                rec.update({"type": "histogram", "file": fname})
            elif isinstance(obj, Html):
                fname = f"{base_name}.html"
                self._writer.enqueue_text_file(self.paths.media_dir / fname, obj.html)
                rec.update({"type": "html", "file": fname})
            elif isinstance(obj, Image):
                saved = obj.save_to(self.paths.media_dir / base_name)
                rec.update({"type": "image", "file": saved.name, "caption": obj.caption})
            else:
                fname = f"{base_name}.json"
                self._writer.enqueue_json_file(self.paths.media_dir / fname, json_sanitize(obj))
                rec.update({"type": "json", "file": fname})
            self._media_manifest.append(rec)
        self._writer.enqueue_json_file(self.paths.media_dir / "index.json", list(self._media_manifest))

    def _flush_buffer_locked(self, step: int, now: float) -> None:
        if not self._step_buffer:
            return
        row: dict[str, Any] = {"_step": step, "_timestamp": now}
        for k, v in self._step_buffer.items():
            row[k] = v
            self.summary.record_scalar(k, v, mode=self._get_summary_mode(k))
        self._step_buffer.clear()
        self._buffer_step = None
        if step > self._step or not self._has_committed:
            self._step = step
            self._has_committed = True
        self._writer.enqueue_metric_row(row)

    def log(
        self,
        data: Mapping[str, Any],
        step: int | None = None,
        commit: bool | None = None,
        sync: bool | None = None,
    ) -> None:
        """Log metrics/media for a step. Non-blocking (<50 us typical overhead)."""
        if self._finished:
            return
        if not isinstance(data, Mapping):
            raise TypeError(f"loglog.log() expects a dict/mapping, got {type(data).__name__}")

        # W&B semantics: commit defaults to True unless step is explicitly None? No: commit defaults to True!
        should_commit = True if commit is None else bool(commit)
        scalars, media = _flatten_log_dict(data)
        now = time.time()

        with self._lock:
            # If caller explicitly jumped to a different step while buffer has pending data, flush old buffer first.
            if step is not None and self._buffer_step is not None and int(step) != self._buffer_step and self._step_buffer:
                self._flush_buffer_locked(self._buffer_step, now)

            if step is not None:
                target_step = int(step)
            elif self._buffer_step is not None:
                target_step = self._buffer_step
            else:
                target_step = (self._step + 1) if self._has_committed else 0

            self._buffer_step = target_step
            if scalars:
                self._step_buffer.update(scalars)

            if media:
                self._persist_media(target_step, media)

            if should_commit:
                if self._step_buffer:
                    self._flush_buffer_locked(target_step, now)
                else:
                    # Still advance step counter if only media was logged with commit=True
                    self._buffer_step = None
                    if target_step > self._step or not self._has_committed:
                        self._step = target_step
                        self._has_committed = True

    def log_code(
        self,
        root: str | os.PathLike[str] = ".",
        name: str | None = None,
        include_fn: Callable[[str], bool] | None = None,
        exclude_fn: Callable[[str], bool] | None = None,
    ) -> Artifact:
        """Capture git diff patch and optionally snapshot matching source files as a code artifact."""
        root_path = Path(root).expanduser().resolve()
        git_info, patch = capture_git_snapshot(cwd=root_path, include_untracked=True)
        with self._lock:
            self._meta["git"] = git_info
            self._writer.enqueue_meta(dict(self._meta))
        if patch:
            self._writer.enqueue_text_file(self.paths.code_patch_file, patch)

        art_name = name or f"source-{self.name}"
        art = Artifact(name=art_name, type="code", metadata={"git": git_info, "root": str(root_path)})
        if include_fn is not None or exclude_fn is not None:
            for dirpath, dirnames, filenames in os.walk(root_path):
                dirnames[:] = sorted(
                    d for d in dirnames if d not in (".git", ".loglog", ".venv", "venv", "node_modules", "__pycache__")
                )
                for fn in sorted(filenames):
                    fp = Path(dirpath) / fn
                    rel = fp.relative_to(root_path).as_posix()
                    if exclude_fn is not None and exclude_fn(rel):
                        continue
                    if include_fn is not None and not include_fn(rel):
                        continue
                    art.add_file(fp, name=rel)
        elif self.paths.code_patch_file.exists():
            self._writer.flush()
            art.add_file(self.paths.code_patch_file, name="code.patch")
        return self.log_artifact(art, aliases=["latest", "code"])

    def log_artifact(
        self,
        artifact_or_path: Artifact | str | os.PathLike[str],
        name: str | None = None,
        type: str | None = None,
        aliases: Sequence[str] | None = None,
        tags: Sequence[str] | None = None,
    ) -> Artifact:
        """Log a 2-tier artifact (verbatim SHA-256 blobs if small, immutable manifest if large)."""
        if isinstance(artifact_or_path, Artifact):
            art = artifact_or_path
        else:
            p = Path(artifact_or_path).expanduser().resolve()
            art = Artifact(name=name or p.name, type=type or "dataset")
            if p.is_dir():
                art.add_dir(p)
            else:
                art.add_file(p)

        # Assign monotonic version per artifact name within this project
        alias_list = list(dict.fromkeys([*(aliases or ()), "latest"]))
        registry_path = self.paths.project_dir / "_artifacts_registry.json"
        registry = read_json_safe(registry_path, {}) or {}
        versions = registry.get(art.name, [])
        version_num = len(versions)
        art.version = f"v{version_num}"
        art.aliases = alias_list
        art.id = f"{self.id}-{sanitize_segment(art.name)}-{art.version}"
        art.logged_step = max(0, self._step)
        art.created_at = time.time()
        if tags:
            art.metadata.setdefault("tags", list(tags))

        rec = art._commit(self.blob_store)
        rec["run_id"] = self.id
        rec["run_name"] = self.name
        rec["project"] = self.project

        with self._lock:
            self._artifacts.append(rec)
            atomic_write_json(self.paths.artifacts_file, self._artifacts)

        versions.append(rec)
        registry[art.name] = versions
        atomic_write_json(registry_path, registry)
        return art

    def use_artifact(
        self,
        artifact_or_name: Artifact | str,
        type: str | None = None,
        aliases: Sequence[str] | None = None,
        use_as: str | None = None,
    ) -> Artifact:
        """Resolve an artifact by `name:alias` or `name:vN` from local `.loglog/` storage."""
        if isinstance(artifact_or_name, Artifact):
            return artifact_or_name
        spec = str(artifact_or_name)
        if "/" in spec:
            proj_part, rest = spec.rsplit("/", 1)
            proj_dir = self.root_dir / sanitize_segment(proj_part)
        else:
            rest = spec
            proj_dir = self.paths.project_dir
        if ":" in rest:
            art_name, tag = rest.split(":", 1)
        else:
            art_name, tag = rest, "latest"

        registry = read_json_safe(proj_dir / "_artifacts_registry.json", {}) or {}
        versions = registry.get(art_name, [])
        if not versions:
            raise FileNotFoundError(f"Artifact {spec!r} not found in {proj_dir}")

        chosen = None
        for rec in reversed(versions):
            if rec.get("version") == tag or tag in (rec.get("aliases") or []):
                chosen = rec
                break
        if chosen is None:
            raise FileNotFoundError(f"Artifact {spec!r} version/alias {tag!r} not found")

        art = Artifact.from_record(chosen, root_dir=self.root_dir)
        with self._lock:
            used = self._meta.setdefault("used_artifacts", [])
            used.append({"name": art.name, "version": art.version, "spec": spec, "use_as": use_as})
            self._writer.enqueue_meta(dict(self._meta))
        return art

    def save(
        self,
        glob_str: str | os.PathLike[str] | None = None,
        base_path: str | os.PathLike[str] | None = None,
        policy: str = "live",
    ) -> list[str]:
        """Copy matched files into `<run_dir>/files/`."""
        if not glob_str:
            return []
        pattern = str(glob_str)
        base = Path(base_path).resolve() if base_path else Path.cwd()
        matches = glob_mod.glob(pattern, recursive=True)
        if not matches and os.path.exists(pattern):
            matches = [pattern]
        dest_root = self.paths.run_dir / "files"
        saved: list[str] = []
        for m in matches:
            src = Path(m).resolve()
            if not src.is_file():
                continue
            try:
                rel = src.relative_to(base)
            except ValueError:
                rel = Path(src.name)
            dst = dest_root / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
            saved.append(str(dst))
        return saved

    def alert(
        self,
        title: str,
        text: str,
        level: AlertLevel | str | None = None,
        wait_duration: int = 300,
    ) -> None:
        """Record an alert event (rendered as vertical event markers in charts)."""
        lvl = level.value if isinstance(level, AlertLevel) else str(level or AlertLevel.INFO.value).upper()
        now = time.time()
        last = self._alert_last_sent.get(title)
        if last is not None and wait_duration > 0 and (now - last) < wait_duration:
            return
        self._alert_last_sent[title] = now
        rec = {
            "title": str(title),
            "text": str(text),
            "level": lvl,
            "step": max(0, self._step),
            "timestamp": now,
        }
        self._writer.enqueue_alert(rec)

    def watch(
        self,
        models: Any,
        criterion: Any = None,
        log: str | None = "gradients",
        log_freq: int = 1000,
        idx: int | None = None,
        log_graph: bool = False,
        log_freq_override: bool = False,
    ) -> None:
        """No-op W&B watch compatibility hook (safe with FSDP / DTensor)."""
        return

    def unwatch(self, models: Any = None) -> None:
        return

    def mark_preempting(self) -> None:
        with self._lock:
            self._meta["status"] = "preempting"
            self._meta["updated_at"] = time.time()
            self._writer.enqueue_meta(dict(self._meta))
        self._writer.flush()

    def _label(self, **kwargs: Any) -> None:
        with self._lock:
            labels = self._meta.setdefault("labels", {})
            labels.update(json_sanitize(kwargs))
            self._writer.enqueue_meta(dict(self._meta))

    def finish(self, exit_code: int | None = 0, quiet: bool | None = None, status: str | None = None) -> None:
        """Flush buffered metrics/media/metadata and finalize the run."""
        with self._lock:
            if self._finished:
                return
            self._finished = True
            now = time.time()
            if self._step_buffer:
                step = self._buffer_step if self._buffer_step is not None else max(0, self._step)
                self._flush_buffer_locked(step, now)

        self._restore_signal_handlers()
        try:
            atexit.unregister(self._atexit_finish)
        except Exception:
            pass

        if self._telemetry is not None:
            self._telemetry.stop()
        if self._capture_thread is not None and self._capture_thread.is_alive():
            self._capture_thread.join(timeout=3.0)

        code = 0 if exit_code is None else int(exit_code)
        final_status = status or ("finished" if code == 0 else "failed")
        with self._lock:
            self._meta["status"] = final_status
            self._meta["exit_code"] = code
            self._meta["finished_at"] = time.time()
            self._meta["updated_at"] = time.time()
            self._meta["last_step"] = max(0, self._step)
            self._meta["media_count"] = self._media_counter
            self._writer.enqueue_meta(dict(self._meta))
            self._writer.enqueue_summary(self.summary.as_dict())
            self._writer.enqueue_config(self.config.as_dict())

        self._writer.close(timeout=10.0)

        # Optional Parquet compaction when pyarrow is installed (best-effort, fast)
        if os.environ.get("LOGLOG_PARQUET", "").lower() in ("1", "true", "yes"):
            try:
                compact_jsonl_to_parquet(self.paths.metrics_file, self.paths.parquet_file)
            except Exception:
                pass

        if self._on_finish is not None:
            try:
                self._on_finish(self)
            except Exception:
                pass

    def __enter__(self) -> Run:
        return self

    def __exit__(self, exc_type: Any, exc_val: Any, exc_tb: Any) -> bool:
        self.finish(exit_code=1 if exc_type is not None else 0)
        return False
