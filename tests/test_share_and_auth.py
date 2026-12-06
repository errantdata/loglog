"""Tests for shared-mode authentication, read-only guards, code/path redaction, and tunnels."""

from __future__ import annotations

import base64
import io
from pathlib import Path
from unittest import mock

import pytest
from fastapi.testclient import TestClient

import loglog as wandb
from loglog.cli import build_parser
from loglog.server.app import create_app
from loglog.server.tunnel import (
    ActiveTunnel,
    TunnelError,
    cloudflared_asset_name,
    extract_tunnel_url,
    format_share_banner,
    start_tunnel,
)


def _seed_run(tmp_path: Path) -> Path:
    ll_root = tmp_path / "secret_workspace"
    with wandb.init(
        project="proj",
        id="r1",
        name="demo-run",
        dir=ll_root,
        config={"lr": 3e-4},
        save_code=False,
    ) as r:
        wandb.log({"eval/loss": 2.5}, step=1)
        art = wandb.Artifact("ckpt", type="model")
        art.add_reference("file:///private/home/user/checkpoints/model.safetensors", name="model.safetensors")
        r.log_artifact(art)
        (Path(r.dir) / "code.patch").write_text("+secret_formula = 42\n", encoding="utf-8")
        (Path(r.dir) / "env.txt").write_text("torch==2.6.0\n", encoding="utf-8")
    return ll_root / ".loglog"


def test_token_auth_cookie_exchange_and_bearer_headers(tmp_path: Path) -> None:
    ll_dir = _seed_run(tmp_path)
    app = create_app(
        roots=[ll_dir],
        state_dir=tmp_path / "state",
        auth_token="tok-secret-123",
        read_only=True,
        hide_code=True,
    )
    client = TestClient(app)

    # Unauthenticated API call returns 401; health does NOT leak roots or state_dir
    assert client.get("/api/runs").status_code == 401
    health = client.get("/api/health")
    assert health.status_code == 200
    assert health.json() == {"status": "ok", "auth_required": True}
    assert health.headers.get("x-robots-tag") == "noindex, nofollow"
    assert health.headers.get("referrer-policy") == "no-referrer"

    # Unauthenticated browser GET / renders the unlock page (401)
    idx = client.get("/")
    assert idx.status_code == 401
    assert "Unlock Dashboard" in idx.text
    assert "/api/auth/login" in idx.text

    # Favicon remains accessible for the unlock screen
    assert client.get("/favicon.svg").status_code == 200

    # Wrong ?token=... stays 401
    bad = client.get("/?token=wrong", follow_redirects=False)
    assert bad.status_code == 401
    assert "Invalid access token" in bad.text

    # Valid ?token=... sets HttpOnly cookie and 302 redirects to strip token from URL
    ok = client.get("/?token=tok-secret-123", follow_redirects=False)
    assert ok.status_code == 302
    assert ok.headers["location"] == "/"
    set_cookie = ok.headers.get("set-cookie", "")
    assert "loglog_session=" in set_cookie
    assert "httponly" in set_cookie.lower()
    # Raw token must never be stored in the cookie value
    assert "tok-secret-123" not in set_cookie

    # Subsequent calls with cookie succeed
    runs_resp = client.get("/api/runs")
    assert runs_resp.status_code == 200
    assert runs_resp.json()["server"] == {
        "read_only": True,
        "hide_code": True,
        "auth_enabled": True,
    }

    # Logout clears session cookie
    assert client.post("/api/auth/logout").status_code == 200
    assert client.get("/api/runs").status_code == 401

    # Bearer & X-LogLog-Token headers work for scripted access
    assert client.get("/api/runs", headers={"Authorization": "Bearer tok-secret-123"}).status_code == 200
    assert client.get("/api/runs", headers={"X-LogLog-Token": "tok-secret-123"}).status_code == 200


def test_password_auth_form_json_basic_and_rate_limit(tmp_path: Path) -> None:
    ll_dir = _seed_run(tmp_path)
    app = create_app(
        roots=[ll_dir],
        state_dir=tmp_path / "state",
        password="correct-horse-battery",
    )
    client = TestClient(app)

    # HTTP Basic Auth works
    b64 = base64.b64encode(b"user:correct-horse-battery").decode("ascii")
    assert client.get("/api/runs", headers={"Authorization": f"Basic {b64}"}).status_code == 200

    # Form login sets cookie and redirects safely (blocking open redirects)
    form_ok = client.post(
        "/api/auth/login",
        content="secret=correct-horse-battery&next=//evil.example.com",
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        follow_redirects=False,
    )
    assert form_ok.status_code == 303
    assert form_ok.headers["location"] == "/"
    assert client.get("/api/runs").status_code == 200
    client.post("/api/auth/logout")

    # JSON login works
    assert (
        client.post("/api/auth/login", json={"password": "correct-horse-battery"}).status_code == 200
    )
    assert client.get("/api/runs").status_code == 200
    client.post("/api/auth/logout")

    # Rate limit triggers 429 after 10 consecutive failed logins
    for _ in range(10):
        r = client.post("/api/auth/login", json={"password": "wrong"})
        assert r.status_code == 401
    limited = client.post("/api/auth/login", json={"password": "correct-horse-battery"})
    assert limited.status_code == 429
    assert limited.headers.get("retry-after") == "60"


def test_read_only_and_hide_code_redaction(tmp_path: Path) -> None:
    ll_dir = _seed_run(tmp_path)
    app = create_app(
        roots=[ll_dir],
        state_dir=tmp_path / "state",
        read_only=True,
        hide_code=True,
    )
    client = TestClient(app)

    # Mutating endpoints are blocked with 403
    assert client.post("/api/views", json={"name": "v1", "config": {}}).status_code == 403
    assert client.delete("/api/views/abc").status_code == 403
    assert client.post("/api/reports", json={"title": "R"}).status_code == 403

    # /api/runs and /api/health redact host filesystem paths & git/host metadata
    runs_data = client.get("/api/runs").json()
    assert all("secret_workspace" not in r for r in runs_data["roots"])
    assert runs_data["roots"] == [".loglog"]
    run_meta = runs_data["runs"][0]
    assert run_meta["path"] == ""
    assert run_meta["git"] == {}
    assert run_meta["host_info"] == {}
    assert run_meta["has_code_patch"] is False
    assert run_meta["has_env"] is False

    health_data = client.get("/api/health").json()
    assert "state_dir" not in health_data
    assert health_data["roots"] == [".loglog"]

    # /api/code-diff hides patch contents
    cd = client.get("/api/code-diff?run_a=proj/r1").json()
    assert cd["hidden"] is True
    assert cd["diff"] == ""
    assert "secret_formula" not in str(cd)

    # /api/run/details hides code_patch, env.txt, and local artifact file:// paths
    det = client.get("/api/run/details?run_key=proj/r1").json()
    assert det["hidden_code"] is True
    assert det["code_patch"] == ""
    assert det["env"] == ""
    assert det["meta"]["path"] == ""
    assert "/private/home/user" not in str(det["artifacts"])
    assert det["artifacts"][0]["entries"]["model.safetensors"]["uri"] == "local://model.safetensors"


def test_tunnel_url_extraction_and_asset_names() -> None:
    cf_line = "2026-12-06T17:00:00Z INF |  https://quick-forest-42.trycloudflare.com  |"
    assert extract_tunnel_url(cf_line, "cloudflare") == "https://quick-forest-42.trycloudflare.com"
    assert extract_tunnel_url("no url here", "cloudflare") is None

    # ANSI-colored localhost.run banner ignores admin.localhost.run and returns *.lhr.life / *.app.lhr.life
    ssh_admin = "Visit https://admin.localhost.run to manage your account"
    assert extract_tunnel_url(ssh_admin, "ssh") is None
    ssh_ok = "\x1b[32ma1b2c3d4e5.lhr.life tunneled with tls termination, https://a1b2c3d4e5.lhr.life\x1b[0m"
    assert extract_tunnel_url(ssh_ok, "ssh") == "https://a1b2c3d4e5.lhr.life"
    ssh_multi = "4f62453937dae0.app.lhr.life tunneled with tls termination, https://4f62453937dae0.app.lhr.life"
    assert extract_tunnel_url(ssh_multi, "ssh") == "https://4f62453937dae0.app.lhr.life"

    assert cloudflared_asset_name("Linux", "x86_64") == ("cloudflared-linux-amd64", False)
    assert cloudflared_asset_name("Linux", "aarch64") == ("cloudflared-linux-arm64", False)
    assert cloudflared_asset_name("Darwin", "arm64") == ("cloudflared-darwin-arm64.tgz", True)
    assert cloudflared_asset_name("Windows", "AMD64") == ("cloudflared-windows-amd64.exe", False)
    with pytest.raises(TunnelError):
        cloudflared_asset_name("Plan9", "mips")


def test_start_tunnel_auto_falls_back_to_ssh_and_stops_cleanly() -> None:
    fake_proc = mock.MagicMock()
    fake_proc.stdout = io.StringIO("connected: https://demo99.lhr.life\n")
    fake_proc.poll.return_value = None

    with (
        mock.patch("loglog.server.tunnel.ensure_cloudflared", side_effect=TunnelError("offline")),
        mock.patch("loglog.server.tunnel.shutil.which", return_value="/usr/bin/ssh"),
        mock.patch("loglog.server.tunnel.subprocess.Popen", return_value=fake_proc) as popen_mock,
    ):
        tunnel = start_tunnel(6060, host="0.0.0.0", provider="auto", timeout=5.0, log_fn=lambda _: None)

    assert isinstance(tunnel, ActiveTunnel)
    assert tunnel.provider == "ssh"
    assert tunnel.public_url == "https://demo99.lhr.life"
    # Always forwards to 127.0.0.1 even if server bound 0.0.0.0
    spawned_cmd = popen_mock.call_args[0][0]
    assert "80:127.0.0.1:6060" in spawned_cmd

    banner = format_share_banner(tunnel, auth_token="abc123", read_only=True, hide_code=True)
    assert "https://demo99.lhr.life/?token=abc123" in banner
    assert "read-only" in banner
    assert "code & paths hidden" in banner

    tunnel.stop()
    fake_proc.terminate.assert_called_once()


def test_cli_serve_share_flags_parse() -> None:
    parser = build_parser()
    args = parser.parse_args(["serve", "--share", "--tunnel", "ssh", "--password", "pw", "--expose-code"])
    assert args.share is True
    assert args.tunnel == "ssh"
    assert args.password == "pw"
    assert args.expose_code is True
    assert args.hide_code is False

    args2 = parser.parse_args(["serve", "--share", "--no-auth", "--allow-writes"])
    assert args2.no_auth is True
    assert args2.allow_writes is True
    assert args2.read_only is False
