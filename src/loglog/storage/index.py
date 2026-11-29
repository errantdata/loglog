"""Regenerable SQLite cache for fast filtering, config diffs, saved views, and report metadata."""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any


class IndexDB:
    """Lightweight SQLite metadata/views/reports store that can be deleted and rebuilt anytime."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=10.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        return conn

    def _init_schema(self) -> None:
        with self._lock, self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS runs (
                    run_key TEXT PRIMARY KEY,
                    run_id TEXT NOT NULL,
                    project TEXT NOT NULL,
                    name TEXT NOT NULL,
                    source TEXT NOT NULL,
                    path TEXT NOT NULL,
                    status TEXT NOT NULL,
                    run_group TEXT,
                    tags_json TEXT NOT NULL,
                    config_json TEXT NOT NULL,
                    summary_json TEXT NOT NULL,
                    last_step INTEGER NOT NULL DEFAULT 0,
                    created_at REAL NOT NULL DEFAULT 0,
                    updated_at REAL NOT NULL DEFAULT 0
                );

                CREATE TABLE IF NOT EXISTS saved_views (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    description TEXT NOT NULL DEFAULT '',
                    config_json TEXT NOT NULL,
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL
                );

                CREATE TABLE IF NOT EXISTS reports (
                    report_hash TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    description TEXT NOT NULL DEFAULT '',
                    report_dir TEXT NOT NULL,
                    html_path TEXT NOT NULL,
                    run_keys_json TEXT NOT NULL,
                    created_at REAL NOT NULL
                );
                """
            )

    def upsert_run(self, rec: dict[str, Any]) -> None:
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO runs (
                    run_key, run_id, project, name, source, path, status,
                    run_group, tags_json, config_json, summary_json,
                    last_step, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(run_key) DO UPDATE SET
                    name=excluded.name,
                    status=excluded.status,
                    run_group=excluded.run_group,
                    tags_json=excluded.tags_json,
                    config_json=excluded.config_json,
                    summary_json=excluded.summary_json,
                    last_step=excluded.last_step,
                    updated_at=excluded.updated_at
                """,
                (
                    rec["run_key"],
                    rec["id"],
                    rec["project"],
                    rec["name"],
                    rec["source"],
                    rec["path"],
                    rec["status"],
                    rec.get("group"),
                    json.dumps(rec.get("tags") or []),
                    json.dumps(rec.get("config") or {}),
                    json.dumps(rec.get("summary") or {}),
                    int(rec.get("last_step") or 0),
                    float(rec.get("created_at") or 0.0),
                    float(rec.get("updated_at") or time.time()),
                ),
            )

    def list_runs(self) -> list[dict[str, Any]]:
        with self._lock, self._connect() as conn:
            rows = conn.execute("SELECT * FROM runs ORDER BY updated_at DESC").fetchall()
            out: list[dict[str, Any]] = []
            for r in rows:
                out.append(
                    {
                        "run_key": r["run_key"],
                        "id": r["run_id"],
                        "project": r["project"],
                        "name": r["name"],
                        "source": r["source"],
                        "path": r["path"],
                        "status": r["status"],
                        "group": r["run_group"],
                        "tags": json.loads(r["tags_json"]),
                        "config": json.loads(r["config_json"]),
                        "summary": json.loads(r["summary_json"]),
                        "last_step": r["last_step"],
                        "created_at": r["created_at"],
                        "updated_at": r["updated_at"],
                    }
                )
            return out

    # --- Saved custom dashboard views ---

    def save_view(self, view_id: str, name: str, config: dict[str, Any], description: str = "") -> dict[str, Any]:
        now = time.time()
        with self._lock, self._connect() as conn:
            existing = conn.execute("SELECT created_at FROM saved_views WHERE id = ?", (view_id,)).fetchone()
            created = float(existing["created_at"]) if existing else now
            conn.execute(
                """
                INSERT INTO saved_views (id, name, description, config_json, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    name=excluded.name,
                    description=excluded.description,
                    config_json=excluded.config_json,
                    updated_at=excluded.updated_at
                """,
                (view_id, name, description, json.dumps(config), created, now),
            )
        return {
            "id": view_id,
            "name": name,
            "description": description,
            "config": config,
            "created_at": created,
            "updated_at": now,
        }

    def list_views(self) -> list[dict[str, Any]]:
        with self._lock, self._connect() as conn:
            rows = conn.execute("SELECT * FROM saved_views ORDER BY updated_at DESC").fetchall()
            return [
                {
                    "id": r["id"],
                    "name": r["name"],
                    "description": r["description"],
                    "config": json.loads(r["config_json"]),
                    "created_at": r["created_at"],
                    "updated_at": r["updated_at"],
                }
                for r in rows
            ]

    def delete_view(self, view_id: str) -> bool:
        with self._lock, self._connect() as conn:
            cur = conn.execute("DELETE FROM saved_views WHERE id = ?", (view_id,))
            return cur.rowcount > 0

    # --- Frozen reports ---

    def upsert_report(
        self,
        report_hash: str,
        title: str,
        report_dir: str,
        html_path: str,
        run_keys: list[str],
        description: str = "",
        created_at: float | None = None,
    ) -> dict[str, Any]:
        ts = float(created_at or time.time())
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO reports (report_hash, title, description, report_dir, html_path, run_keys_json, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(report_hash) DO UPDATE SET
                    title=excluded.title,
                    description=excluded.description,
                    report_dir=excluded.report_dir,
                    html_path=excluded.html_path,
                    run_keys_json=excluded.run_keys_json
                """,
                (report_hash, title, description, report_dir, html_path, json.dumps(run_keys), ts),
            )
        return {
            "hash": report_hash,
            "title": title,
            "description": description,
            "report_dir": report_dir,
            "html_path": html_path,
            "run_keys": run_keys,
            "created_at": ts,
        }

    def get_report(self, report_hash: str) -> dict[str, Any] | None:
        with self._lock, self._connect() as conn:
            r = conn.execute("SELECT * FROM reports WHERE report_hash = ?", (report_hash,)).fetchone()
            if not r:
                return None
            return {
                "hash": r["report_hash"],
                "title": r["title"],
                "description": r["description"],
                "report_dir": r["report_dir"],
                "html_path": r["html_path"],
                "run_keys": json.loads(r["run_keys_json"]),
                "created_at": r["created_at"],
            }

    def list_reports(self) -> list[dict[str, Any]]:
        with self._lock, self._connect() as conn:
            rows = conn.execute("SELECT * FROM reports ORDER BY created_at DESC").fetchall()
            return [
                {
                    "hash": r["report_hash"],
                    "title": r["title"],
                    "description": r["description"],
                    "report_dir": r["report_dir"],
                    "html_path": r["html_path"],
                    "run_keys": json.loads(r["run_keys_json"]),
                    "created_at": r["created_at"],
                }
                for r in rows
            ]
