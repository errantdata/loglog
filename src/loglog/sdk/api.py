"""Local read-only `loglog.Api()` compatible with `wandb.Api()`."""

from __future__ import annotations

import os
from collections.abc import Iterator, Sequence
from pathlib import Path
from typing import Any

from loglog.sdk.types import Artifact
from loglog.storage.layout import read_json_safe, resolve_root_dir, sanitize_segment
from loglog.storage.reader import MetricsSeriesCache


class ApiRun:
    """Read-only view of a stored LogLog run."""

    def __init__(self, run_dir: Path, root_dir: Path) -> None:
        self.run_dir = Path(run_dir)
        self.root_dir = Path(root_dir)
        self._meta: dict[str, Any] = read_json_safe(self.run_dir / "meta.json", {}) or {}
        self.config: dict[str, Any] = read_json_safe(self.run_dir / "config.json", {}) or {}
        self.summary: dict[str, Any] = read_json_safe(self.run_dir / "summary.json", {}) or {}

    @property
    def id(self) -> str:
        return str(self._meta.get("id") or self.run_dir.name)

    @property
    def name(self) -> str:
        return str(self._meta.get("name") or self.id)

    @property
    def project(self) -> str:
        return str(self._meta.get("project") or self.run_dir.parent.name)

    @property
    def entity(self) -> str:
        return str(self._meta.get("entity") or "local")

    @property
    def group(self) -> str | None:
        return self._meta.get("group")

    @property
    def state(self) -> str:
        return str(self._meta.get("status") or "finished")

    @property
    def tags(self) -> list[str]:
        return list(self._meta.get("tags") or [])

    @property
    def notes(self) -> str:
        return str(self._meta.get("notes") or "")

    @property
    def path(self) -> list[str]:
        return [self.entity, self.project, self.id]

    @property
    def code_patch(self) -> str:
        p = self.run_dir / "code.patch"
        return p.read_text(encoding="utf-8", errors="replace") if p.exists() else ""

    def scan_history(
        self,
        keys: Sequence[str] | None = None,
        page_size: int = 1000,
        min_step: int | None = None,
        max_step: int | None = None,
    ) -> Iterator[dict[str, Any]]:
        cache = MetricsSeriesCache(self.run_dir / "metrics.jsonl")
        cache.refresh()
        key_set = set(keys) if keys is not None else None
        for step in sorted(cache.step_rows.keys()):
            if min_step is not None and step < min_step:
                continue
            if max_step is not None and step > max_step:
                continue
            vals = cache.step_rows[step]
            if key_set is not None:
                filtered = {k: v for k, v in vals.items() if k in key_set}
                if not filtered:
                    continue
                yield {"_step": step, **filtered}
            else:
                yield {"_step": step, **vals}

    def history(
        self,
        samples: int | None = None,
        keys: Sequence[str] | None = None,
        x_axis: str = "_step",
        pandas: bool = False,
    ) -> Any:
        rows = list(self.scan_history(keys=keys))
        if samples is not None and samples > 0 and len(rows) > samples:
            stride = len(rows) / samples
            rows = [rows[int(i * stride)] for i in range(samples - 1)] + [rows[-1]]
        if pandas:
            try:
                import pandas as pd  # type: ignore[import-not-found]

                return pd.DataFrame(rows)
            except ImportError:
                pass
        return rows

    def logged_artifacts(self) -> list[Artifact]:
        recs = read_json_safe(self.run_dir / "artifacts.json", []) or []
        return [Artifact.from_record(r, root_dir=self.root_dir) for r in recs]


class Api:
    """Local read-only query client compatible with `wandb.Api()`."""

    def __init__(
        self,
        root_dir: str | os.PathLike[str] | None = None,
        overrides: dict[str, Any] | None = None,
        timeout: int | None = None,
    ) -> None:
        self.root_dir = resolve_root_dir(root_dir)
        self.overrides = overrides or {}
        self.timeout = timeout

    def projects(self, entity: str | None = None) -> list[str]:
        if not self.root_dir.exists():
            return []
        out: list[str] = []
        for child in sorted(self.root_dir.iterdir()):
            if not child.is_dir() or child.name in ("blobs", "reports", "artifacts_cache") or child.name.startswith("."):
                continue
            out.append(child.name)
        return out

    def runs(
        self,
        path: str | None = None,
        filters: dict[str, Any] | None = None,
        order: str | None = None,
    ) -> list[ApiRun]:
        projects: list[str]
        if path:
            # Accept "project" or "entity/project"
            proj = path.strip("/").split("/")[-1]
            projects = [sanitize_segment(proj)]
        else:
            projects = self.projects()

        found: list[ApiRun] = []
        for proj in projects:
            pdir = self.root_dir / proj
            if not pdir.is_dir():
                continue
            for rdir in sorted(pdir.iterdir()):
                if rdir.is_dir() and (rdir / "meta.json").exists():
                    ar = ApiRun(rdir, self.root_dir)
                    if filters and not self._matches_filter(ar, filters):
                        continue
                    found.append(ar)

        found.sort(key=lambda r: float(r._meta.get("created_at") or 0.0), reverse=True)
        return found

    def run(self, path: str) -> ApiRun:
        parts = [p for p in path.strip("/").split("/") if p]
        if len(parts) == 2:
            project, run_id = parts
        elif len(parts) == 3:
            _, project, run_id = parts
        else:
            raise ValueError(f"Expected 'project/run_id' or 'entity/project/run_id', got {path!r}")
        rdir = self.root_dir / sanitize_segment(project) / sanitize_segment(run_id)
        if not (rdir / "meta.json").exists():
            raise FileNotFoundError(f"Run {path!r} not found under {self.root_dir}")
        return ApiRun(rdir, self.root_dir)

    def artifact(self, name: str, type: str | None = None) -> Artifact:
        parts = [p for p in name.strip("/").split("/") if p]
        if len(parts) == 1:
            art_spec = parts[0]
            projects = self.projects()
        else:
            art_spec = parts[-1]
            projects = [sanitize_segment(parts[-2])]
        art_name, tag = art_spec.split(":", 1) if ":" in art_spec else (art_spec, "latest")
        for proj in projects:
            reg = read_json_safe(self.root_dir / proj / "_artifacts_registry.json", {}) or {}
            versions = reg.get(art_name, [])
            for rec in reversed(versions):
                if rec.get("version") == tag or tag in (rec.get("aliases") or []):
                    return Artifact.from_record(rec, root_dir=self.root_dir)
        raise FileNotFoundError(f"Artifact {name!r} not found under {self.root_dir}")

    @staticmethod
    def _matches_filter(run: ApiRun, filters: dict[str, Any]) -> bool:
        for k, expected in filters.items():
            if k.startswith("config."):
                val = run.config.get(k[7:])
            elif k.startswith("summary_metrics."):
                val = run.summary.get(k[16:])
            else:
                val = getattr(run, k, run._meta.get(k))
            if val != expected:
                return False
        return True
