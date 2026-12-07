"""FastAPI backend serving live `.loglog/` + `tfevents` runs, saved views, and `/r/<hash>` reports."""

from __future__ import annotations

import json
import secrets
import time
from collections.abc import Sequence
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from loglog.server.auth import (
    SESSION_COOKIE_NAME,
    AccessConfig,
    client_ip,
    is_https_request,
    render_login_html,
    safe_redirect_target,
    sanitize_artifacts,
    sanitize_root_label,
    sanitize_run_meta,
    strip_token_from_url,
)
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

_HIDDEN_CODE_MESSAGE = (
    "Code & environment inspection is hidden in shared mode (restart with --expose-code to enable)."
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


def _set_session_cookie(response: Response, request: Request, access: AccessConfig) -> None:
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=access.make_session_cookie(),
        httponly=True,
        samesite="lax",
        secure=is_https_request(request),
        path="/",
    )


def create_app(
    roots: Sequence[str | Path],
    state_dir: str | Path | None = None,
    *,
    auth_token: str | None = None,
    password: str | None = None,
    read_only: bool = False,
    hide_code: bool = False,
) -> FastAPI:
    store = RunStore(roots=roots, state_dir=state_dir)
    access = AccessConfig(
        auth_token=auth_token,
        password=password,
        read_only=read_only,
        hide_code=hide_code,
    )

    app = FastAPI(
        title="LogLog",
        description="Local-first experiment tracker & scaling-law dashboard",
        version="0.2.1",
    )
    app.state.store = store
    app.state.access = access

    # Only enable wildcard CORS when auth is disabled (same-origin SPA needs no CORS headers).
    if not access.auth_enabled:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=["*"],
            allow_methods=["*"],
            allow_headers=["*"],
        )

    @app.middleware("http")
    async def access_control_middleware(request: Request, call_next):
        path = request.url.path
        shared_mode = access.auth_enabled or access.read_only or access.hide_code

        def _apply_headers(resp: Response) -> Response:
            if shared_mode:
                resp.headers.setdefault("X-Robots-Tag", "noindex, nofollow")
                resp.headers.setdefault("X-Frame-Options", "SAMEORIGIN")
                resp.headers.setdefault("Referrer-Policy", "no-referrer")
            return resp

        if access.auth_enabled:
            exempt = path in ("/favicon.svg", "/favicon.ico", "/api/auth/login", "/api/auth/logout", "/api/health")
            if not exempt:
                # Support one-click `?token=...` links on HTML routes by exchanging for an HttpOnly
                # session cookie and redirecting to strip the token from the URL bar & history.
                query_token = request.query_params.get("token")
                if query_token is not None and request.method in ("GET", "HEAD") and not path.startswith("/api/"):
                    ip = client_ip(request)
                    if access.is_rate_limited(ip):
                        return _apply_headers(
                            HTMLResponse(
                                render_login_html(
                                    auth_mode=access.auth_mode,
                                    next_path=strip_token_from_url(request),
                                    error="Too many failed attempts. Please wait a minute and try again.",
                                    favicon_svg=FAVICON_SVG,
                                ),
                                status_code=429,
                                headers={"Retry-After": "60"},
                            )
                        )
                    if access.verify_secret(query_token):
                        access.clear_failures(ip)
                        clean_dest = safe_redirect_target(strip_token_from_url(request))
                        resp = RedirectResponse(url=clean_dest, status_code=302)
                        resp.headers["Cache-Control"] = "no-store"
                        _set_session_cookie(resp, request, access)
                        return _apply_headers(resp)
                    access.record_failure(ip)
                    return _apply_headers(
                        HTMLResponse(
                            render_login_html(
                                auth_mode=access.auth_mode,
                                next_path=strip_token_from_url(request),
                                error="Invalid access token.",
                                favicon_svg=FAVICON_SVG,
                            ),
                            status_code=401,
                        )
                    )

                if not access.verify_request(request):
                    if path.startswith("/api/"):
                        return _apply_headers(
                            JSONResponse(
                                {"detail": "Authentication required"},
                                status_code=401,
                                headers={"WWW-Authenticate": 'Bearer realm="LogLog"'},
                            )
                        )
                    if path.startswith("/assets/"):
                        return _apply_headers(Response(status_code=401))
                    return _apply_headers(
                        HTMLResponse(
                            render_login_html(
                                auth_mode=access.auth_mode,
                                next_path=path,
                                favicon_svg=FAVICON_SVG,
                            ),
                            status_code=401,
                        )
                    )

        resp = await call_next(request)
        return _apply_headers(resp)

    def _require_writable() -> None:
        if access.read_only:
            raise HTTPException(
                status_code=403,
                detail="Server is running in read-only mode (restart with --allow-writes to modify).",
            )

    def _server_policy() -> dict[str, Any]:
        return {
            "read_only": access.read_only,
            "hide_code": access.hide_code,
            "auth_enabled": access.auth_enabled,
        }

    # --- Authentication routes ---

    @app.post("/api/auth/login")
    async def auth_login(request: Request) -> Response:
        if not access.auth_enabled:
            return RedirectResponse(url="/", status_code=303)

        ip = client_ip(request)
        ctype = (request.headers.get("content-type") or "").lower()
        is_json = "application/json" in ctype

        if access.is_rate_limited(ip):
            if is_json:
                return JSONResponse(
                    {"detail": "Too many failed attempts. Try again in 60 seconds."},
                    status_code=429,
                    headers={"Retry-After": "60"},
                )
            return HTMLResponse(
                render_login_html(
                    auth_mode=access.auth_mode,
                    next_path="/",
                    error="Too many failed attempts. Please wait a minute and try again.",
                    favicon_svg=FAVICON_SVG,
                ),
                status_code=429,
                headers={"Retry-After": "60"},
            )

        body = await request.body()
        secret_val = ""
        next_path = "/"
        if is_json:
            try:
                payload = json.loads(body.decode("utf-8") or "{}")
            except Exception:
                payload = {}
            secret_val = str(payload.get("secret") or payload.get("password") or payload.get("token") or "")
            next_path = safe_redirect_target(str(payload.get("next") or "/"))
        else:
            parsed = parse_qs(body.decode("utf-8", errors="replace"), keep_blank_values=True)
            secret_val = (parsed.get("secret") or parsed.get("password") or parsed.get("token") or [""])[0]
            next_path = safe_redirect_target((parsed.get("next") or ["/"])[0])

        if not access.verify_secret(secret_val):
            access.record_failure(ip)
            if is_json:
                return JSONResponse({"detail": "Invalid credentials"}, status_code=401)
            return HTMLResponse(
                render_login_html(
                    auth_mode=access.auth_mode,
                    next_path=next_path,
                    error="Invalid password or access token.",
                    favicon_svg=FAVICON_SVG,
                ),
                status_code=401,
            )

        access.clear_failures(ip)
        if is_json:
            resp: Response = JSONResponse({"ok": True, "next": next_path})
        else:
            resp = RedirectResponse(url=next_path, status_code=303)
        resp.headers["Cache-Control"] = "no-store"
        _set_session_cookie(resp, request, access)
        return resp

    @app.post("/api/auth/logout")
    def auth_logout(request: Request) -> JSONResponse:
        resp = JSONResponse({"ok": True})
        resp.delete_cookie(key=SESSION_COOKIE_NAME, path="/")
        return resp

    # --- Health & runs ---

    @app.get("/api/health")
    def health(request: Request) -> dict[str, Any]:
        if access.auth_enabled and not access.verify_request(request):
            return {"status": "ok", "auth_required": True}
        roots_out = (
            [sanitize_root_label(str(r)) for r in store.roots]
            if access.hide_code
            else [str(r) for r in store.roots]
        )
        out: dict[str, Any] = {
            "status": "ok",
            "ts": time.time(),
            "roots": roots_out,
            "server": _server_policy(),
        }
        if not access.hide_code:
            out["state_dir"] = str(store.state_dir)
        return out

    @app.get("/api/runs")
    def list_runs(refresh: bool = True) -> dict[str, Any]:
        runs = store.list_runs_metadata(refresh=refresh)
        all_metrics = sorted({m for r in runs for m in r.get("metrics", [])})
        if access.hide_code:
            runs = [sanitize_run_meta(r) for r in runs]
            roots_out = [sanitize_root_label(str(r)) for r in store.roots]
        else:
            roots_out = [str(r) for r in store.roots]
        return {
            "ts": time.time(),
            "roots": roots_out,
            "runs": runs,
            "metrics": all_metrics,
            "server": _server_policy(),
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
        if access.hide_code:
            return {
                "run_a": run_a,
                "run_b": run_b,
                "mode": "hidden",
                "hidden": True,
                "message": _HIDDEN_CODE_MESSAGE,
                "diff": "",
                "git_a": {},
                "git_b": {},
            }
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
        if access.hide_code:
            return {
                "meta": sanitize_run_meta(robj.to_metadata_dict()),
                "artifacts": sanitize_artifacts(robj.artifacts),
                "media": robj.media,
                "alerts": robj.alerts,
                "env": "",
                "code_patch": "",
                "hidden_code": True,
                "hidden_message": _HIDDEN_CODE_MESSAGE,
            }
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
        _require_writable()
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
        _require_writable()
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
        out_rows: list[dict[str, Any]] = []
        for r in rows:
            item = dict(r)
            item["permalink"] = f"/r/{item['hash']}"
            item["download_url"] = f"/api/reports/{item['hash']}/download"
            if access.hide_code:
                item.pop("report_dir", None)
                item.pop("html_path", None)
            out_rows.append(item)
        return {"reports": out_rows}

    @app.post("/api/reports")
    def create_report(req: CreateReportRequest) -> dict[str, Any]:
        _require_writable()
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
            include_code_diffs=False if access.hide_code else req.include_code_diffs,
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
            "Run <code>cd web && npm run build</code>.</p></body></html>"
        )

    return app
