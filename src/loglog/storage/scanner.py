"""Unified discovery and incremental caching across `.loglog/` runs and raw `tfevents` directories."""

from __future__ import annotations

import difflib
import os
import threading
import time
from collections.abc import Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from loglog.storage.index import IndexDB
from loglog.storage.layout import read_json_safe
from loglog.storage.reader import MetricsSeriesCache, read_alerts
from loglog.storage.tfevents import TFEventsRunCache, is_tfevents_file


def downsample_lttb(points: list[tuple[float, float, float]], max_points: int) -> list[tuple[float, float, float]]:
    """Largest-Triangle-Three-Buckets downsampling preserving visual peaks/valleys + endpoints.

    Input tuples are `(x_step, wall_time, y_value)`.
    """
    n = len(points)
    if max_points <= 2 or n <= max_points:
        return points
    sampled: list[tuple[float, float, float]] = [points[0]]
    bucket_size = (n - 2) / (max_points - 2)
    a = 0
    for i in range(max_points - 2):
        avg_start = int((i + 1) * bucket_size) + 1
        avg_end = min(int((i + 2) * bucket_size) + 1, n)
        avg_len = max(1, avg_end - avg_start)
        avg_x = sum(points[j][0] for j in range(avg_start, avg_end)) / avg_len
        avg_y = sum(points[j][2] for j in range(avg_start, avg_end)) / avg_len

        range_start = int(i * bucket_size) + 1
        range_end = min(int((i + 1) * bucket_size) + 1, n - 1)
        ax, _, ay = points[a]
        best_idx = range_start
        best_area = -1.0
        for j in range(range_start, max(range_start + 1, range_end)):
            px, _, py = points[j]
            area = abs((ax - avg_x) * (py - ay) - (ax - px) * (avg_y - ay))
            if area > best_area:
                best_area = area
                best_idx = j
        sampled.append(points[best_idx])
        a = best_idx
    sampled.append(points[-1])
    return sampled


def flatten_config(cfg: dict[str, Any], prefix: str = "") -> dict[str, Any]:
    """Flatten nested config dicts into dotted keys for diff-only config comparison."""
    out: dict[str, Any] = {}
    for k, v in cfg.items():
        key = f"{prefix}.{k}" if prefix else str(k)
        if isinstance(v, dict) and v:
            out.update(flatten_config(v, prefix=key))
        else:
            out[key] = v
    return out


@dataclass
class TrackedRun:
    run_key: str
    run_id: str
    project: str
    name: str
    source: str  # "loglog" | "tfevents"
    run_dir: Path
    root_dir: Path
    loglog_cache: MetricsSeriesCache | None = None
    tf_cache: TFEventsRunCache | None = None
    meta: dict[str, Any] = field(default_factory=dict)
    config: dict[str, Any] = field(default_factory=dict)
    summary: dict[str, Any] = field(default_factory=dict)
    artifacts: list[dict[str, Any]] = field(default_factory=list)
    alerts: list[dict[str, Any]] = field(default_factory=list)
    media: list[dict[str, Any]] = field(default_factory=list)
    has_code_patch: bool = False
    has_env: bool = False
    last_refreshed: float = 0.0

    def refresh(self) -> None:
        if self.source == "loglog":
            self.meta = read_json_safe(self.run_dir / "meta.json", self.meta) or self.meta
            self.config = read_json_safe(self.run_dir / "config.json", self.config) or self.config
            self.summary = read_json_safe(self.run_dir / "summary.json", self.summary) or self.summary
            self.artifacts = read_json_safe(self.run_dir / "artifacts.json", []) or []
            self.alerts = read_alerts(self.run_dir / "alerts.jsonl")
            self.media = read_json_safe(self.run_dir / "media" / "index.json", []) or []
            self.has_code_patch = (self.run_dir / "code.patch").exists()
            self.has_env = (self.run_dir / "env.txt").exists()
            self.name = str(self.meta.get("name") or self.run_id)
            if self.loglog_cache is None:
                self.loglog_cache = MetricsSeriesCache(self.run_dir / "metrics.jsonl")
            self.loglog_cache.refresh()
            # Also merge sibling tfevents if present in the run dir
            if any(is_tfevents_file(p) for p in self.run_dir.iterdir()):
                if self.tf_cache is None:
                    self.tf_cache = TFEventsRunCache(self.run_dir)
                self.tf_cache.refresh()
        else:
            if self.tf_cache is None:
                self.tf_cache = TFEventsRunCache(self.run_dir)
            self.tf_cache.refresh()
            latest = self.tf_cache.latest_values()
            self.summary = latest
            # Infer live/idle status from recent mtime (active if modified within 180s)
            mtime = self._latest_mtime()
            is_live = (time.time() - mtime) < 180.0
            self.meta = {
                "id": self.run_id,
                "name": self.name,
                "project": self.project,
                "status": "running" if is_live else "finished",
                "created_at": self.tf_cache.first_wall_time or mtime,
                "updated_at": self.tf_cache.last_wall_time or mtime,
                "last_step": self.tf_cache.max_step,
                "tags": ["tfevents"],
                "metric_defs": [],
            }
        self.last_refreshed = time.time()

    def _latest_mtime(self) -> float:
        best = 0.0
        try:
            for p in self.run_dir.iterdir():
                if is_tfevents_file(p):
                    mt = p.stat().st_mtime
                    if mt > best:
                        best = mt
        except OSError:
            pass
        return best or time.time()

    def all_series(self) -> dict[str, list[tuple[int, float, float]]]:
        merged: dict[str, list[tuple[int, float, float]]] = {}
        if self.tf_cache is not None:
            merged.update(self.tf_cache.series)
        if self.loglog_cache is not None:
            merged.update(self.loglog_cache.series)
        return merged

    def tags_list(self) -> list[str]:
        return sorted(self.all_series().keys())

    def last_step(self) -> int:
        s = int(self.meta.get("last_step") or 0)
        if self.loglog_cache is not None:
            s = max(s, self.loglog_cache.max_step)
        if self.tf_cache is not None:
            s = max(s, self.tf_cache.max_step)
        return s

    def to_metadata_dict(self) -> dict[str, Any]:
        latest = {}
        if self.tf_cache is not None:
            latest.update(self.tf_cache.latest_values())
        if self.loglog_cache is not None:
            latest.update(self.loglog_cache.latest_values())
        merged_summary = {**latest, **self.summary}
        return {
            "run_key": self.run_key,
            "id": self.run_id,
            "project": self.project,
            "name": self.name,
            "source": self.source,
            "path": str(self.run_dir),
            "status": str(self.meta.get("status") or "finished"),
            "group": self.meta.get("group"),
            "job_type": self.meta.get("job_type"),
            "tags": list(self.meta.get("tags") or []),
            "notes": str(self.meta.get("notes") or ""),
            "created_at": float(self.meta.get("created_at") or 0.0),
            "updated_at": float(self.meta.get("updated_at") or self.last_refreshed),
            "last_step": self.last_step(),
            "metric_defs": list(self.meta.get("metric_defs") or []),
            "git": self.meta.get("git") or {},
            "host_info": self.meta.get("host_info") or {},
            "config": self.config,
            "summary": merged_summary,
            "metrics": self.tags_list(),
            "has_code_patch": self.has_code_patch,
            "has_env": self.has_env,
            "artifact_count": len(self.artifacts),
            "media_count": len(self.media),
            "alert_count": len(self.alerts),
        }


class RunStore:
    """Unified run registry scanning one or more directories for `.loglog/` and `tfevents` runs."""

    def __init__(
        self,
        roots: Sequence[str | os.PathLike[str]],
        state_dir: str | os.PathLike[str] | None = None,
    ) -> None:
        self.roots = [Path(r).expanduser().resolve() for r in roots]
        if state_dir is not None:
            self.state_dir = Path(state_dir).expanduser().resolve()
        else:
            # Prefer a `.loglog` root if one was passed, otherwise `<first_root>/.loglog`
            existing_ll = next((r for r in self.roots if r.name == ".loglog"), None)
            if existing_ll is not None:
                self.state_dir = existing_ll
            else:
                self.state_dir = self.roots[0] / ".loglog" if self.roots else Path.cwd() / ".loglog"
        self.index = IndexDB(self.state_dir / "index.sqlite")
        self._lock = threading.RLock()
        self._runs: dict[str, TrackedRun] = {}
        self.scan()

    def scan(self) -> list[TrackedRun]:
        """Discover any new `.loglog/` or `tfevents` runs and incrementally refresh all active caches."""
        with self._lock:
            discovered: dict[str, TrackedRun] = {}

            for root in self.roots:
                if not root.exists():
                    continue
                self._discover_under(root, discovered)

            # Merge discovered runs preserving existing incremental caches
            for key, candidate in discovered.items():
                existing = self._runs.get(key)
                if existing is not None and existing.run_dir == candidate.run_dir and existing.source == candidate.source:
                    existing.refresh()
                    self.index.upsert_run(existing.to_metadata_dict())
                else:
                    candidate.refresh()
                    self._runs[key] = candidate
                    self.index.upsert_run(candidate.to_metadata_dict())

            # Remove runs whose directories no longer exist
            for stale in [k for k in self._runs if k not in discovered]:
                del self._runs[stale]

            return list(self._runs.values())

    def _discover_under(self, root: Path, out: dict[str, TrackedRun]) -> None:
        # Case 1: root itself is a single `.loglog` run directory (contains meta.json)
        if (root / "meta.json").is_file():
            meta = read_json_safe(root / "meta.json", {}) or {}
            project = str(meta.get("project") or root.parent.name or "default")
            run_id = str(meta.get("id") or root.name)
            key = f"{project}/{run_id}"
            out[key] = TrackedRun(
                run_key=key,
                run_id=run_id,
                project=project,
                name=str(meta.get("name") or run_id),
                source="loglog",
                run_dir=root,
                root_dir=root.parent.parent,
            )
            return

        # Walk up to depth 4 to find both `.loglog` run dirs and `tfevents` run dirs
        skip_dirs = {".git", "node_modules", "__pycache__", ".venv", "venv", "blobs", "reports", "artifacts_cache", "raw_logs"}
        root_depth = len(root.parts)

        for dirpath, dirnames, filenames in os.walk(root):
            cur = Path(dirpath)
            depth = len(cur.parts) - root_depth
            if depth > 4:
                dirnames[:] = []
                continue

            # Prune non-run directories (keep `.loglog`!)
            dirnames[:] = sorted(
                d for d in dirnames if d not in skip_dirs and (not d.startswith(".") or d == ".loglog")
            )

            # Native LogLog run directory?
            if "meta.json" in filenames and ("metrics.jsonl" in filenames or "config.json" in filenames):
                meta = read_json_safe(cur / "meta.json", {}) or {}
                project = str(meta.get("project") or cur.parent.name or "default")
                run_id = str(meta.get("id") or cur.name)
                key = f"{project}/{run_id}"
                out[key] = TrackedRun(
                    run_key=key,
                    run_id=run_id,
                    project=project,
                    name=str(meta.get("name") or run_id),
                    source="loglog",
                    run_dir=cur,
                    root_dir=cur.parent.parent,
                )
                # Don't recurse inside a run dir (`media/`, `files/`)
                dirnames[:] = []
                continue

            # Raw TensorBoard tfevents run directory?
            if any("tfevents" in fn for fn in filenames):
                rel = cur.relative_to(root).as_posix() if cur != root else cur.name
                project = root.name if cur != root else (root.parent.name or "tensorboard")
                run_name = rel if rel != "." else cur.name
                key = f"tb:{project}/{run_name}"
                out[key] = TrackedRun(
                    run_key=key,
                    run_id=run_name,
                    project=project,
                    name=run_name,
                    source="tfevents",
                    run_dir=cur,
                    root_dir=root,
                )

    def get_run(self, run_key: str) -> TrackedRun | None:
        with self._lock:
            return self._runs.get(run_key)

    def list_runs_metadata(self, refresh: bool = True) -> list[dict[str, Any]]:
        if refresh:
            self.scan()
        with self._lock:
            items = [r.to_metadata_dict() for r in self._runs.values()]
        items.sort(key=lambda r: (0 if r["status"] == "running" else 1, -r["updated_at"], r["name"]))
        return items

    def get_scalars(
        self,
        run_keys: Sequence[str] | None = None,
        metrics: Sequence[str] | None = None,
        max_points: int = 1200,
        refresh: bool = True,
    ) -> dict[str, dict[str, list[list[float]]]]:
        """Return `{run_key: {metric: [[step, wall_time, value], ...]}}`."""
        if refresh:
            self.scan()
        metric_set = set(metrics) if metrics else None
        out: dict[str, dict[str, list[list[float]]]] = {}
        with self._lock:
            targets = (
                [self._runs[k] for k in run_keys if k in self._runs]
                if run_keys
                else list(self._runs.values())
            )
            for run in targets:
                series_map = run.all_series()
                run_out: dict[str, list[list[float]]] = {}
                for tag, pts in series_map.items():
                    if metric_set is not None and tag not in metric_set:
                        continue
                    sampled = downsample_lttb(pts, max_points) if max_points > 0 else pts
                    run_out[tag] = [[int(p[0]), round(float(p[1]), 3), float(p[2])] for p in sampled]
                out[run.run_key] = run_out
        return out

    def config_diff(self, run_keys: Sequence[str] | None = None, only_diff: bool = True) -> dict[str, Any]:
        """Compute flattened hyperparameter table across runs, optionally hiding identical keys."""
        with self._lock:
            targets = (
                [self._runs[k] for k in run_keys if k in self._runs]
                if run_keys
                else list(self._runs.values())
            )
            flattened = {r.run_key: flatten_config(r.config) for r in targets}
            run_names = {r.run_key: r.name for r in targets}

        all_keys = sorted({k for cfg in flattened.values() for k in cfg.keys()})
        rows: list[dict[str, Any]] = []
        identical_count = 0
        for key in all_keys:
            values = {rk: flattened[rk].get(key) for rk in flattened}
            distinct = {repr(v) for v in values.values()}
            differs = len(distinct) > 1
            if not differs:
                identical_count += 1
            if only_diff and not differs and len(flattened) > 1:
                continue
            rows.append({"key": key, "differs": differs, "values": values})

        return {
            "runs": [{"run_key": rk, "name": run_names[rk]} for rk in flattened],
            "rows": rows,
            "total_keys": len(all_keys),
            "identical_hidden": identical_count if (only_diff and len(flattened) > 1) else 0,
        }

    def code_diff(self, run_a_key: str, run_b_key: str | None = None) -> dict[str, Any]:
        """Return a run's `code.patch` or a unified diff comparing two runs' code snapshots."""
        run_a = self.get_run(run_a_key)
        if run_a is None:
            raise KeyError(f"Unknown run {run_a_key!r}")
        patch_a = (
            (run_a.run_dir / "code.patch").read_text(encoding="utf-8", errors="replace")
            if (run_a.run_dir / "code.patch").exists()
            else ""
        )
        if not run_b_key:
            return {
                "run_a": run_a.run_key,
                "name_a": run_a.name,
                "git_a": run_a.meta.get("git") or {},
                "patch_a": patch_a,
                "diff": patch_a,
            }
        run_b = self.get_run(run_b_key)
        if run_b is None:
            raise KeyError(f"Unknown run {run_b_key!r}")
        patch_b = (
            (run_b.run_dir / "code.patch").read_text(encoding="utf-8", errors="replace")
            if (run_b.run_dir / "code.patch").exists()
            else ""
        )
        unified = "".join(
            difflib.unified_diff(
                patch_a.splitlines(keepends=True),
                patch_b.splitlines(keepends=True),
                fromfile=f"{run_a.name}/code.patch",
                tofile=f"{run_b.name}/code.patch",
            )
        )
        return {
            "run_a": run_a.run_key,
            "name_a": run_a.name,
            "git_a": run_a.meta.get("git") or {},
            "run_b": run_b.run_key,
            "name_b": run_b.name,
            "git_b": run_b.meta.get("git") or {},
            "patch_a": patch_a,
            "patch_b": patch_b,
            "diff": unified,
        }
