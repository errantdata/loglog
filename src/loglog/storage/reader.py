"""Incremental byte-offset metrics.jsonl reader and optional Parquet compaction."""

from __future__ import annotations

import json
import math
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


@dataclass
class ScalarPoint:
    step: int
    wall_time: float
    value: float


@dataclass
class MetricsSeriesCache:
    """In-memory incremental cache for a single `metrics.jsonl` file."""

    path: Path
    offset: int = 0
    inode: int | None = None
    series: dict[str, list[tuple[int, float, float]]] = field(default_factory=dict)
    step_rows: dict[int, dict[str, float]] = field(default_factory=dict)
    max_step: int = 0
    first_wall_time: float | None = None
    last_wall_time: float | None = None
    num_rows: int = 0

    def refresh(self) -> int:
        """Read any newly appended complete lines from `metrics.jsonl`.

        Returns the number of new rows ingested. Safe against concurrent partial writes.
        """
        if not self.path.exists():
            return 0
        stat = self.path.stat()
        # Handle file truncation/replacement
        if self.inode is not None and (stat.st_ino != self.inode or stat.st_size < self.offset):
            self.offset = 0
            self.series.clear()
            self.step_rows.clear()
            self.max_step = 0
            self.first_wall_time = None
            self.last_wall_time = None
            self.num_rows = 0
        self.inode = stat.st_ino
        if stat.st_size == self.offset:
            return 0

        added = 0
        with open(self.path, "rb") as f:
            f.seek(self.offset)
            while True:
                line_start = f.tell()
                raw = f.readline()
                if not raw:
                    break
                if not raw.endswith(b"\n"):
                    # Partial trailing write in progress; rewind and wait for next refresh
                    f.seek(line_start)
                    break
                self.offset = f.tell()
                text = raw.decode("utf-8", errors="replace").strip()
                if not text:
                    continue
                try:
                    row = json.loads(text)
                except json.JSONDecodeError:
                    continue
                if not isinstance(row, dict):
                    continue
                step = int(row.get("_step", self.num_rows))
                wall = float(row.get("_timestamp", 0.0))
                if wall > 0:
                    if self.first_wall_time is None:
                        self.first_wall_time = wall
                    self.last_wall_time = wall
                if step > self.max_step:
                    self.max_step = step
                step_bucket = self.step_rows.setdefault(step, {})
                for k, v in row.items():
                    if k.startswith("_"):
                        continue
                    if isinstance(v, bool):
                        val = 1.0 if v else 0.0
                    elif isinstance(v, (int, float)):
                        val = float(v)
                    else:
                        continue
                    if math.isnan(val) or math.isinf(val):
                        continue
                    self.series.setdefault(k, []).append((step, wall, val))
                    step_bucket[k] = val
                self.num_rows += 1
                added += 1
        return added

    def latest_values(self) -> dict[str, float]:
        out: dict[str, float] = {}
        for tag, pts in self.series.items():
            if pts:
                out[tag] = pts[-1][2]
        return out


def read_alerts(alerts_path: Path) -> list[dict[str, Any]]:
    """Read all logged alerts from `alerts.jsonl`."""
    if not alerts_path.exists():
        return []
    out: list[dict[str, Any]] = []
    try:
        with open(alerts_path, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    item = json.loads(line)
                    if isinstance(item, dict):
                        out.append(item)
                except json.JSONDecodeError:
                    continue
    except OSError:
        return []
    return out


def compact_jsonl_to_parquet(jsonl_path: Path, parquet_path: Path) -> bool:
    """Optionally export `metrics.jsonl` to `metrics.parquet` if `pyarrow` is available."""
    try:
        import pyarrow as pa
        import pyarrow.parquet as pq
    except ImportError:
        return False
    if not jsonl_path.exists():
        return False
    rows: list[dict[str, Any]] = []
    keys: set[str] = set()
    with open(jsonl_path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(rec, dict):
                rows.append(rec)
                keys.update(rec.keys())
    if not rows:
        return False
    ordered_keys = sorted(keys, key=lambda k: (0 if k == "_step" else 1 if k == "_timestamp" else 2, k))
    columns: dict[str, list[Any]] = {k: [r.get(k) for r in rows] for k in ordered_keys}
    table = pa.table(columns)
    pq.write_table(table, parquet_path, compression="zstd")
    return True
