"""FastAPI backend serving live `.loglog/` + `tfevents` runs, saved views, and `/r/<hash>` reports."""

from __future__ import annotations

import secrets
import time
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from loglog.storage.layout import read_json_safe
from loglog.storage.reports import STATIC_DIR, freeze_report
from loglog.storage.scanner import RunStore

# Same mark as the data-URI <link rel="icon"> in web/index.html & web/report_template.html
# and web/src/components/LogLogLogo.tsx — keep all four in sync.
FAVICON_SVG = (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
    '<rect width="64" height="64" rx="14" fill="#1c2433"/>'
    '<path d="M8 15 Q28 21 56 31" fill="none" stroke="#f0b429" stroke-width="8" stroke-linecap="round"/>'
    '<path d="M8 24 Q28 38 56 52" fill="none" stroke="#58a6ff" stroke-width="8.5" stroke-linecap="round"/>'
    "</svg>"
)


class SaveViewRequest(BaseModel):
    id: str | None = None
    name: str
    description: str = ""
    config: dict[str, Any] = Field(default_factory=dict)


class CreateReportRequest(BaseModel):
    title: str
    description: str = ""
    markdown: str = ""
    blocks: list[dict[str, Any]] | None = None
    run_keys: list[str] | None = None
    panels: list[dict[str, Any]] | None = None
    view_settings: dict[str, Any] | None = None
    max_step: int | None = None
    max_points: int = 2000
    include_code_diffs: bool = True
    include_artifacts: bool = True


def create_app(
    roots: Sequence[str | Path],
    state_dir: str | Path | None = None,
) -> FastAPI:
    store = RunStore(roots=roots, state_dir=state_dir)

    app = FastAPI(
        title="LogLog",
        description="Local-first experiment tracker & scaling-law dashboard",
        version="0.1.1",
    )
    app.state.store = store

    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.get("/api/health")
    def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "ts": time.time(),
            "roots": [str(r) for r in store.roots],
            "state_dir": str(store.state_dir),
        }

    @app.get("/api/runs")
    def list_runs(refresh: bool = True) -> dict[str, Any]:
        runs = store.list_runs_metadata(refresh=refresh)
        all_metrics = sorted({m for r in runs for m in r.get("metrics", [])})
        return {
            "ts": time.time(),
            "roots": [str(r) for r in store.roots],
            "runs": runs,
            "metrics": all_metrics,
        }

    @app.get("/api/scalars")
    def get_scalars(
        runs: str | None = Query(default=None, description="Comma-separated run_keys"),
        metrics: str | None = Query(default=None, description="Comma-separated metric names"),
        max_points: int = Query(default=1200, ge=0, le=50000),
        refresh: bool = True,
    ) -> dict[str, Any]:
        run_list = [x.strip() for x in runs.split(",") if x.strip()] if runs else None
        metric_list = [x.strip() for x in metrics.split(",") if x.strip()] if metrics else None
        scalars = store.get_scalars(
            run_keys=run_list,
            metrics=metric_list,
            max_points=max_points,
            refresh=refresh,
        )
        alerts: dict[str, list[dict[str, Any]]] = {}
        for rk in scalars:
            robj = store.get_run(rk)
            if robj and robj.alerts:
                alerts[rk] = robj.alerts
        return {"ts": time.time(), "scalars": scalars, "alerts": alerts}

    @app.get("/api/config-diff")
    def get_config_diff(
        runs: str | None = None,
        only_diff: bool = True,
    ) -> dict[str, Any]:
        run_list = [x.strip() for x in runs.split(",") if x.strip()] if runs else None
        return store.config_diff(run_keys=run_list, only_diff=only_diff)

    @app.get("/api/code-diff")
    def get_code_diff(
        run_a: str = Query(...),
        run_b: str | None = Query(default=None),
    ) -> dict[str, Any]:
        try:
            return store.code_diff(run_a, run_b)
        except KeyError as e:
            raise HTTPException(status_code=404, detail=str(e))

    @app.get("/api/run/details")
    def get_run_details(run_key: str = Query(...)) -> dict[str, Any]:
        robj = store.get_run(run_key)
        if robj is None:
            raise HTTPException(status_code=404, detail=f"Run {run_key!r} not found")
        robj.refresh()
        env_txt = ""
        if (robj.run_dir / "env.txt").exists():
            env_txt = (robj.run_dir / "env.txt").read_text(encoding="utf-8", errors="replace")
        code_patch = ""
        if (robj.run_dir / "code.patch").exists():
            code_patch = (robj.run_dir / "code.patch").read_text(encoding="utf-8", errors="replace")
        return {
            "meta": robj.to_metadata_dict(),
            "artifacts": robj.artifacts,
            "media": robj.media,
            "alerts": robj.alerts,
            "env": env_txt,
            "code_patch": code_patch,
        }

    @app.get("/api/run/media")
    def get_run_media(run_key: str = Query(...), file: str = Query(...)):
        robj = store.get_run(run_key)
        if robj is None:
            raise HTTPException(status_code=404, detail=f"Run {run_key!r} not found")
        media_root = (robj.run_dir / "media").resolve()
        target = (media_root / file).resolve()
        try:
            target.relative_to(media_root)
        except ValueError:
            raise HTTPException(status_code=400, detail="Invalid media file path")
        if not target.is_file():
            raise HTTPException(status_code=404, detail="Media file not found")
        if target.suffix == ".json":
            return JSONResponse(read_json_safe(target, {}))
        return FileResponse(target)

    # --- Saved custom dashboard views ---

    @app.get("/api/views")
    def list_views() -> dict[str, Any]:
        return {"views": store.index.list_views()}

    @app.post("/api/views")
    def save_view(req: SaveViewRequest) -> dict[str, Any]:
        vid = req.id or secrets.token_hex(4)
        saved = store.index.save_view(
            view_id=vid,
            name=req.name.strip() or "Untitled View",
            description=req.description,
            config=req.config,
        )
        return {"view": saved}

    @app.delete("/api/views/{view_id}")
    def delete_view(view_id: str) -> dict[str, Any]:
        deleted = store.index.delete_view(view_id)
        if not deleted:
            raise HTTPException(status_code=404, detail=f"View {view_id!r} not found")
        return {"deleted": True, "id": view_id}

    # --- Frozen reports ---

    @app.get("/api/reports")
    def list_reports() -> dict[str, Any]:
        # Also auto-discover any reports on disk not yet in index.sqlite (if index was regenerated)
        reports_root = store.state_dir / "reports"
        if reports_root.is_dir():
            for child in sorted(reports_root.iterdir()):
                jpath = child / "report.json"
                hpath = child / "report.html"
                if child.is_dir() and jpath.is_file() and hpath.is_file():
                    if store.index.get_report(child.name) is None:
                        data = read_json_safe(jpath, {}) or {}
                        meta = data.get("meta") or {}
                        store.index.upsert_report(
                            report_hash=child.name,
                            title=str(meta.get("title") or child.name),
                            description=str(meta.get("description") or ""),
                            report_dir=str(child),
                            html_path=str(hpath),
                            run_keys=[r.get("run_key", "") for r in data.get("runs", [])],
                            created_at=float(meta.get("created_at") or child.stat().st_mtime),
                        )
        rows = store.index.list_reports()
        for r in rows:
            r["permalink"] = f"/r/{r['hash']}"
            r["download_url"] = f"/api/reports/{r['hash']}/download"
        return {"reports": rows}

    @app.post("/api/reports")
    def create_report(req: CreateReportRequest) -> dict[str, Any]:
        created = freeze_report(
            store,
            title=req.title.strip() or "Frozen Experiment Report",
            description=req.description,
            markdown=req.markdown,
            blocks=req.blocks,
            run_keys=req.run_keys,
            panels=req.panels,
            view_settings=req.view_settings,
            max_step=req.max_step,
            max_points=req.max_points,
            include_code_diffs=req.include_code_diffs,
            include_artifacts=req.include_artifacts,
        )
        return {"report": created}

    def _resolve_report_paths(report_hash: str) -> tuple[Path, Path]:
        rec = store.index.get_report(report_hash)
        if rec:
            rdir = Path(rec["report_dir"])
            hpath = Path(rec["html_path"])
            if hpath.is_file():
                return rdir / "report.json", hpath
        # Direct filesystem fallback (if SQLite cache was wiped)
        rdir = (store.state_dir / "reports" / report_hash).resolve()
        try:
            rdir.relative_to((store.state_dir / "reports").resolve())
        except ValueError:
            raise HTTPException(status_code=400, detail="Invalid report hash")
        hpath = rdir / "report.html"
        if not hpath.is_file():
            raise HTTPException(status_code=404, detail=f"Report {report_hash!r} not found")
        return rdir / "report.json", hpath

    @app.get("/api/reports/{report_hash}")
    def get_report_json(report_hash: str) -> JSONResponse:
        jpath, _ = _resolve_report_paths(report_hash)
        if not jpath.is_file():
            raise HTTPException(status_code=404, detail="Report JSON missing")
        return JSONResponse(read_json_safe(jpath, {}))

    @app.get("/api/reports/{report_hash}/download")
    def download_report_html(report_hash: str) -> FileResponse:
        _, hpath = _resolve_report_paths(report_hash)
        return FileResponse(
            hpath,
            media_type="text/html; charset=utf-8",
            filename=f"loglog-report-{report_hash}.html",
        )

    @app.get("/r/{report_hash}", response_class=HTMLResponse)
    def view_report_permalink(report_hash: str) -> HTMLResponse:
        _, hpath = _resolve_report_paths(report_hash)
        return HTMLResponse(hpath.read_text(encoding="utf-8"))

    # --- Favicon & Built frontend static SPA ---
    @app.get("/favicon.svg")
    @app.get("/favicon.ico")
    def serve_favicon() -> Response:
        return Response(content=FAVICON_SVG, media_type="image/svg+xml")

    assets_dir = STATIC_DIR / "assets"
    if assets_dir.is_dir():
        app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

    @app.get("/", response_class=HTMLResponse)
    def serve_index():
        index_html = STATIC_DIR / "index.html"
        if index_html.is_file():
            return HTMLResponse(index_html.read_text(encoding="utf-8"))
        return HTMLResponse(
            "<html><body style='background:#0d1117;color:#e6edf3;font-family:sans-serif;padding:24px'>"
            "<h2>LogLog backend is running</h2>"
            "<p>Frontend bundle not found in <code>src/loglog/server/static/index.html</code>. "
            "Run <code>cd web && pnpm build</code>.</p></body></html>"
        )

    return app
