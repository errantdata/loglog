"""Non-blocking background writer thread keeping `loglog.log()` under ~50 us on the training thread."""

from __future__ import annotations

import json
import queue
import threading
import time
from pathlib import Path
from typing import Any

from loglog.storage.layout import RunPaths, atomic_write_json, atomic_write_text

_SENTINEL = object()


class BackgroundWriter:
    """Single background consumer that batches metrics appends and debounces JSON metadata writes."""

    def __init__(self, paths: RunPaths, flush_interval_sec: float = 0.25) -> None:
        self.paths = paths
        self.flush_interval_sec = flush_interval_sec
        self._q: queue.Queue[Any] = queue.Queue()
        self._closed = False
        self._lock = threading.Lock()
        self._pending_config: dict[str, Any] | None = None
        self._pending_summary: dict[str, Any] | None = None
        self._pending_meta: dict[str, Any] | None = None
        self._last_json_flush = 0.0
        self._thread = threading.Thread(
            target=self._worker, name=f"loglog-writer-{paths.run_id}", daemon=True
        )
        self._thread.start()

    def enqueue_metric_row(self, row: dict[str, Any]) -> None:
        if not self._closed:
            self._q.put(("metric", row))

    def enqueue_alert(self, alert: dict[str, Any]) -> None:
        if not self._closed:
            self._q.put(("alert", alert))

    def enqueue_config(self, config_dict: dict[str, Any]) -> None:
        with self._lock:
            self._pending_config = config_dict
        if not self._closed:
            self._q.put(("poke", None))

    def enqueue_summary(self, summary_dict: dict[str, Any]) -> None:
        with self._lock:
            self._pending_summary = summary_dict
        if not self._closed:
            self._q.put(("poke", None))

    def enqueue_meta(self, meta_dict: dict[str, Any]) -> None:
        with self._lock:
            self._pending_meta = meta_dict
        if not self._closed:
            self._q.put(("poke", None))

    def enqueue_text_file(self, path: Path, content: str) -> None:
        if not self._closed:
            self._q.put(("text", (path, content)))

    def enqueue_json_file(self, path: Path, payload: Any) -> None:
        if not self._closed:
            self._q.put(("json", (path, payload)))

    def flush(self, timeout: float = 10.0) -> None:
        if self._closed:
            return
        evt = threading.Event()
        self._q.put(("flush", evt))
        evt.wait(timeout=timeout)

    def close(self, timeout: float = 10.0) -> None:
        if self._closed:
            return
        self._closed = True
        self._q.put(_SENTINEL)
        self._thread.join(timeout=timeout)

    def _flush_pending_jsons(self, force: bool = False) -> None:
        now = time.monotonic()
        if not force and (now - self._last_json_flush) < self.flush_interval_sec:
            return
        with self._lock:
            cfg = self._pending_config
            summ = self._pending_summary
            meta = self._pending_meta
            self._pending_config = None
            self._pending_summary = None
            self._pending_meta = None
        if cfg is not None:
            atomic_write_json(self.paths.config_file, cfg)
        if summ is not None:
            atomic_write_json(self.paths.summary_file, summ)
        if meta is not None:
            atomic_write_json(self.paths.meta_file, meta)
        if cfg is not None or summ is not None or meta is not None:
            self._last_json_flush = now

    def _worker(self) -> None:
        metrics_fh = None
        alerts_fh = None
        try:
            self.paths.ensure_dirs()
            metrics_fh = open(self.paths.metrics_file, "a", encoding="utf-8", buffering=1)
            while True:
                try:
                    item = self._q.get(timeout=self.flush_interval_sec)
                except queue.Empty:
                    self._flush_pending_jsons(force=True)
                    continue

                batch = [item]
                # Drain any immediately queued items to amortize syscalls
                for _ in range(256):
                    try:
                        batch.append(self._q.get_nowait())
                    except queue.Empty:
                        break

                stop = False
                flush_events: list[threading.Event] = []
                metric_lines: list[str] = []
                alert_lines: list[str] = []

                for entry in batch:
                    if entry is _SENTINEL:
                        stop = True
                        continue
                    kind, payload = entry
                    if kind == "metric":
                        metric_lines.append(
                            json.dumps(payload, separators=(",", ":"), ensure_ascii=False) + "\n"
                        )
                    elif kind == "alert":
                        alert_lines.append(
                            json.dumps(payload, separators=(",", ":"), ensure_ascii=False) + "\n"
                        )
                    elif kind == "text":
                        p, txt = payload
                        atomic_write_text(p, txt)
                    elif kind == "json":
                        p, obj = payload
                        atomic_write_json(p, obj)
                    elif kind == "flush":
                        flush_events.append(payload)

                if metric_lines:
                    metrics_fh.writelines(metric_lines)
                    metrics_fh.flush()

                if alert_lines:
                    if alerts_fh is None:
                        alerts_fh = open(self.paths.alerts_file, "a", encoding="utf-8", buffering=1)
                    alerts_fh.writelines(alert_lines)
                    alerts_fh.flush()

                force = stop or bool(flush_events)
                self._flush_pending_jsons(force=force)

                for evt in flush_events:
                    evt.set()
                if stop:
                    break
        finally:
            try:
                self._flush_pending_jsons(force=True)
            except Exception:
                pass
            if metrics_fh is not None:
                try:
                    metrics_fh.flush()
                    metrics_fh.close()
                except Exception:
                    pass
            if alerts_fh is not None:
                try:
                    alerts_fh.flush()
                    alerts_fh.close()
                except Exception:
                    pass
