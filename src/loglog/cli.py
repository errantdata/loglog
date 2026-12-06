"""LogLog command-line interface: `serve`, `run`, `freeze`, `ls`."""

from __future__ import annotations

import argparse
import atexit
import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import webbrowser
from collections.abc import Sequence
from pathlib import Path

_WANDB_SHIM_PY = '''"""Auto-generated LogLog W&B shim module."""
import loglog as _ll
_ll.shim_wandb(set_dummy_api_key=True)
from loglog import *  # noqa: F401,F403
__version__ = _ll.__version__
'''


def _default_roots(paths: Sequence[str]) -> list[Path]:
    if paths:
        return [Path(p).expanduser().resolve() for p in paths]
    cwd = Path.cwd()
    if (cwd / ".loglog").is_dir():
        return [cwd / ".loglog"]
    return [cwd]


def _cmd_serve(args: argparse.Namespace) -> int:
    import uvicorn

    from loglog.server.app import create_app
    from loglog.server.tunnel import ActiveTunnel, start_tunnel_async

    roots = _default_roots(args.paths)
    share = bool(args.share)

    password = args.password or os.environ.get("LOGLOG_PASSWORD") or None
    auth_token = args.auth_token or os.environ.get("LOGLOG_AUTH_TOKEN") or None

    if args.no_auth and (password or auth_token):
        print("Error: --no-auth cannot be combined with --password or --auth-token.", file=sys.stderr)
        return 2

    if share and not args.no_auth and not password and not auth_token:
        auth_token = secrets.token_urlsafe(24)

    if args.read_only:
        read_only = True
    elif args.allow_writes:
        read_only = False
    else:
        read_only = share

    if args.hide_code:
        hide_code = True
    elif args.expose_code:
        hide_code = False
    else:
        hide_code = share

    app = create_app(
        roots=roots,
        state_dir=args.state_dir,
        auth_token=auth_token,
        password=password,
        read_only=read_only,
        hide_code=hide_code,
    )
    url = f"http://{args.host}:{args.port}"
    print(f"LogLog serving {len(roots)} path(s) on {url}")
    for r in roots:
        print(f"  - {r}")

    if not share:
        if auth_token:
            print(f"  Auth:       Token-protected -> {url}/?token={auth_token}")
        elif password:
            print("  Auth:       Password-protected (unlock prompt in browser)")
        flags = []
        if read_only:
            flags.append("read-only")
        if hide_code:
            flags.append("code & paths hidden")
        if flags:
            print(f"  Safeguards: {' · '.join(flags)}")

    if args.open:
        open_url = f"{url}/?token={auth_token}" if auth_token else url
        try:
            webbrowser.open(open_url)
        except Exception:
            pass

    stop_event = threading.Event()
    tunnel_holder: list[ActiveTunnel] = []

    def _cleanup_tunnels() -> None:
        stop_event.set()
        for t in list(tunnel_holder):
            t.stop()

    atexit.register(_cleanup_tunnels)

    if share:
        print(f"Opening public HTTPS share tunnel ({args.tunnel})...", flush=True)
        start_tunnel_async(
            host=args.host,
            port=args.port,
            provider=args.tunnel,
            auth_token=auth_token,
            password_set=bool(password),
            read_only=read_only,
            hide_code=hide_code,
            stop_event=stop_event,
            tunnel_holder=tunnel_holder,
        )

    try:
        uvicorn.run(
            app,
            host=args.host,
            port=args.port,
            log_level="warning" if args.quiet else "info",
            proxy_headers=share or bool(auth_token or password),
        )
    finally:
        _cleanup_tunnels()
    return 0


def _cmd_run(args: argparse.Namespace) -> int:
    cmd = list(args.command)
    if cmd and cmd[0] == "--":
        cmd = cmd[1:]
    if not cmd:
        print("Error: provide a command after `--`, e.g. `loglog run --shim-wandb -- python train.py`", file=sys.stderr)
        return 2

    env = os.environ.copy()
    if args.project:
        env["LOGLOG_PROJECT"] = args.project
        env["WANDB_PROJECT"] = args.project
    if args.name:
        env["LOGLOG_NAME"] = args.name
        env["WANDB_NAME"] = args.name
    if args.group:
        env["LOGLOG_RUN_GROUP"] = args.group
        env["WANDB_RUN_GROUP"] = args.group
    if args.dir:
        env["LOGLOG_DIR"] = str(Path(args.dir).expanduser().resolve())
        env["WANDB_DIR"] = env["LOGLOG_DIR"]
    if args.telemetry:
        env["LOGLOG_TELEMETRY"] = "1"
    if args.save_untracked:
        env["LOGLOG_SAVE_UNTRACKED"] = "1"

    shim_dir: str | None = None
    try:
        if args.shim_wandb:
            shim_dir = tempfile.mkdtemp(prefix="loglog-wandb-shim-")
            Path(shim_dir, "wandb.py").write_text(_WANDB_SHIM_PY, encoding="utf-8")
            prev_pp = env.get("PYTHONPATH", "")
            env["PYTHONPATH"] = f"{shim_dir}{os.pathsep}{prev_pp}" if prev_pp else shim_dir
            if not env.get("WANDB_API_KEY"):
                env["WANDB_API_KEY"] = "loglog-local"

        proc = subprocess.run(cmd, env=env)
        return int(proc.returncode)
    finally:
        if shim_dir is not None:
            shutil.rmtree(shim_dir, ignore_errors=True)


def _cmd_freeze(args: argparse.Namespace) -> int:
    from loglog.storage.reports import freeze_report
    from loglog.storage.scanner import RunStore

    roots = _default_roots(args.paths)
    store = RunStore(roots=roots, state_dir=args.state_dir)

    markdown = args.markdown or ""
    if args.markdown_file:
        markdown = Path(args.markdown_file).expanduser().read_text(encoding="utf-8")

    run_keys = [x.strip() for x in args.runs.split(",") if x.strip()] if args.runs else None
    view_settings: dict[str, object] = {}
    if args.baseline:
        view_settings["baselineRunKey"] = args.baseline
    if args.x_mode:
        view_settings["xMode"] = args.x_mode
    if args.x_metric:
        view_settings["xMetric"] = args.x_metric

    res = freeze_report(
        store,
        title=args.title,
        description=args.description or "",
        markdown=markdown,
        run_keys=run_keys,
        view_settings=view_settings or None,
        max_step=args.max_step,
        output_html_path=Path(args.output) if args.output else None,
    )
    print(f"Frozen report {res['hash']} ({res['html_bytes'] / 1024:.1f} KiB)")
    print(f"  Bundle:    {res['report_dir']}")
    print(f"  HTML:      {args.output or res['html_path']}")
    print(f"  Permalink: {res['permalink']} (when running `loglog serve`)")
    return 0


def _cmd_ls(args: argparse.Namespace) -> int:
    from loglog.storage.scanner import RunStore

    roots = _default_roots(args.paths)
    store = RunStore(roots=roots, state_dir=args.state_dir)
    runs = store.list_runs_metadata(refresh=False)
    if args.json:
        print(json.dumps(runs, indent=2))
        return 0
    if not runs:
        print("No LogLog or TensorBoard runs found.")
        return 0
    header = f"{'SOURCE':<9} {'STATUS':<10} {'PROJECT':<18} {'NAME':<26} {'STEP':>8}  {'KEY SUMMARY'}"
    print(header)
    print("-" * len(header))
    for r in runs:
        summ = r.get("summary") or {}
        highlights = []
        for k in ("eval/loss", "eval/accuracy", "train/step_loss", "train/loss"):
            if k in summ and isinstance(summ[k], (int, float)):
                highlights.append(f"{k}={summ[k]:.4g}")
        if not highlights:
            for k, v in list(summ.items())[:3]:
                if isinstance(v, (int, float)):
                    highlights.append(f"{k}={v:.4g}")
        print(
            f"{r['source']:<9} {r['status']:<10} {r['project'][:18]:<18} "
            f"{r['name'][:26]:<26} {int(r['last_step']):>8}  {', '.join(highlights)}"
        )
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="loglog",
        description="LogLog — lightweight local-first W&B drop-in & TensorBoard dashboard.",
    )
    sub = parser.add_subparsers(dest="subcommand", required=True)

    # serve
    p_serve = sub.add_parser("serve", help="Serve interactive dashboard for .loglog/ and tfevents directories")
    p_serve.add_argument("paths", nargs="*", help="One or more directories containing .loglog/ or tfevents runs")
    p_serve.add_argument("--host", default="127.0.0.1", help="Bind address (default: 127.0.0.1)")
    p_serve.add_argument("-p", "--port", type=int, default=6060, help="Port (default: 6060)")
    p_serve.add_argument("--state-dir", default=None, help="Directory for SQLite index and frozen reports")
    p_serve.add_argument("--open", action="store_true", help="Open browser automatically")
    p_serve.add_argument("-q", "--quiet", action="store_true", help="Reduce uvicorn access logs")
    p_serve.add_argument(
        "--share",
        action="store_true",
        help="Expose dashboard via a free, zero-account HTTPS tunnel (defaults to token auth, --read-only, --hide-code)",
    )
    p_serve.add_argument(
        "--tunnel",
        choices=["auto", "cloudflare", "ssh"],
        default="auto",
        help="Tunnel provider for --share (default: auto = cloudflared, fallback ssh/localhost.run)",
    )
    p_serve.add_argument(
        "--password",
        default=None,
        help="Require a password to view the dashboard (or set LOGLOG_PASSWORD)",
    )
    p_serve.add_argument(
        "--auth-token",
        default=None,
        help="Require a specific access token (or set LOGLOG_AUTH_TOKEN)",
    )
    p_serve.add_argument(
        "--no-auth",
        action="store_true",
        help="Disable automatic access token when using --share (public unauthenticated access)",
    )
    ro_grp = p_serve.add_mutually_exclusive_group()
    ro_grp.add_argument(
        "--read-only",
        action="store_true",
        help="Disable mutating endpoints (save/delete views, freeze reports); default ON with --share",
    )
    ro_grp.add_argument(
        "--allow-writes",
        action="store_true",
        help="Allow saving views and freezing reports even when --share is enabled",
    )
    code_grp = p_serve.add_mutually_exclusive_group()
    code_grp.add_argument(
        "--hide-code",
        action="store_true",
        help="Hide code.patch, env.txt, git metadata, and host paths; default ON with --share",
    )
    code_grp.add_argument(
        "--expose-code",
        action="store_true",
        help="Expose code diffs, env.txt, and host paths even when --share is enabled",
    )
    p_serve.set_defaults(func=_cmd_serve)

    # run
    p_run = sub.add_parser("run", help="Run a training command with LogLog environment & optional W&B shim")
    p_run.add_argument("--shim-wandb", action="store_true", help="Intercept `import wandb` and route to LogLog")
    p_run.add_argument("--project", default=None, help="Override LOGLOG_PROJECT / WANDB_PROJECT")
    p_run.add_argument("--name", default=None, help="Override LOGLOG_NAME / WANDB_NAME")
    p_run.add_argument("--group", default=None, help="Override LOGLOG_RUN_GROUP / WANDB_RUN_GROUP")
    p_run.add_argument("--dir", default=None, help="Override LOGLOG_DIR / WANDB_DIR")
    p_run.add_argument("--telemetry", action="store_true", help="Enable background GPU/CPU system telemetry")
    p_run.add_argument("--save-untracked", action="store_true", help="Include untracked source files in code.patch")
    p_run.add_argument("command", nargs=argparse.REMAINDER, help="Command to execute (prefix with `--`)")
    p_run.set_defaults(func=_cmd_run)

    # freeze
    p_freeze = sub.add_parser("freeze", help="Freeze an immutable snapshot report + standalone .html")
    p_freeze.add_argument("paths", nargs="*", help="Directories containing runs")
    p_freeze.add_argument("--title", required=True, help="Report title")
    p_freeze.add_argument("--description", default="", help="Short subtitle/description")
    p_freeze.add_argument("--markdown", default="", help="Inline Markdown narrative")
    p_freeze.add_argument("--markdown-file", default=None, help="Path to Markdown narrative file")
    p_freeze.add_argument("--runs", default=None, help="Comma-separated run keys, IDs, or names to include")
    p_freeze.add_argument("--baseline", default=None, help="Baseline run (key, ID or name) for Delta panels")
    p_freeze.add_argument("--max-step", type=int, default=None, help="Freeze metrics at <= max_step")
    p_freeze.add_argument("--x-mode", choices=["step", "tokens", "wall", "metric"], default=None)
    p_freeze.add_argument("--x-metric", default=None, help="Metric name to use as X-axis")
    p_freeze.add_argument("-o", "--output", default=None, help="Write standalone .html copy to this path")
    p_freeze.add_argument("--state-dir", default=None, help="Directory for index and reports store")
    p_freeze.set_defaults(func=_cmd_freeze)

    # ls
    p_ls = sub.add_parser("ls", help="List discovered LogLog and TensorBoard runs")
    p_ls.add_argument("paths", nargs="*", help="Directories to scan")
    p_ls.add_argument("--state-dir", default=None)
    p_ls.add_argument("--json", action="store_true", help="Output raw JSON")
    p_ls.set_defaults(func=_cmd_ls)

    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
