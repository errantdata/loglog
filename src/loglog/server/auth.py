"""Access control, session cookies, unlock gate, and privacy redaction for shared LogLog servers."""

from __future__ import annotations

import base64
import hashlib
import hmac
import html
import secrets
import time
from collections import defaultdict, deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import urlencode

from fastapi import Request

SESSION_COOKIE_NAME = "loglog_session"
_MAX_FAILURES_PER_WINDOW = 10
_RATE_WINDOW_SECONDS = 60.0


def _const_eq(a: str, b: str) -> bool:
    return hmac.compare_digest(a.encode("utf-8"), b.encode("utf-8"))


def is_https_request(request: Request) -> bool:
    if request.url.scheme == "https":
        return True
    fwd = request.headers.get("x-forwarded-proto", "")
    if fwd.split(",")[0].strip().lower() == "https":
        return True
    if request.headers.get("x-forwarded-ssl", "").strip().lower() == "on":
        return True
    if "proto=https" in request.headers.get("forwarded", "").lower():
        return True
    if '"https"' in request.headers.get("cf-visitor", "").lower():
        return True
    host = request.headers.get("host", "").split(":")[0].strip().lower()
    if host.endswith(".trycloudflare.com") or host.endswith(".lhr.life"):
        return True
    return False


def client_ip(request: Request) -> str:
    # Prefer direct peer address unless behind a known local reverse proxy/tunnel on loopback
    host = request.client.host if request.client else "unknown"
    if host in ("127.0.0.1", "::1", "localhost"):
        for hdr in ("cf-connecting-ip", "x-forwarded-for"):
            val = request.headers.get(hdr)
            if val:
                return val.split(",")[0].strip()
    return host


def safe_redirect_target(next_path: str | None) -> str:
    if not next_path:
        return "/"
    cleaned = next_path.strip()
    if not cleaned.startswith("/") or cleaned.startswith("//") or "\\" in cleaned:
        return "/"
    return cleaned


def strip_token_from_url(request: Request) -> str:
    """Return same-origin path + query with any `token` parameter removed."""
    path = request.url.path or "/"
    kept = [(k, v) for k, v in request.query_params.multi_items() if k != "token"]
    if not kept:
        return path
    return f"{path}?{urlencode(kept)}"


@dataclass
class AccessConfig:
    """Server access-control and redaction policy."""

    auth_token: str | None = None
    password: str | None = None
    read_only: bool = False
    hide_code: bool = False
    _signing_key: bytes = field(default_factory=lambda: secrets.token_bytes(32), repr=False)
    _failed_logins: dict[str, deque[float]] = field(
        default_factory=lambda: defaultdict(deque), repr=False
    )

    def __post_init__(self) -> None:
        if self.auth_token is not None and not self.auth_token.strip():
            self.auth_token = None
        if self.password is not None and not self.password.strip():
            self.password = None

    @property
    def auth_enabled(self) -> bool:
        return bool(self.auth_token or self.password)

    @property
    def auth_mode(self) -> str:
        if self.password and self.auth_token:
            return "password_or_token"
        if self.password:
            return "password"
        if self.auth_token:
            return "token"
        return "none"

    def make_session_cookie(self) -> str:
        nonce = secrets.token_urlsafe(16)
        sig = hmac.new(self._signing_key, nonce.encode("ascii"), hashlib.sha256).hexdigest()
        return f"v1.{nonce}.{sig}"

    def verify_session_cookie(self, raw: str | None) -> bool:
        if not raw:
            return False
        parts = raw.split(".")
        if len(parts) != 3 or parts[0] != "v1":
            return False
        nonce, sig = parts[1], parts[2]
        expected = hmac.new(self._signing_key, nonce.encode("ascii"), hashlib.sha256).hexdigest()
        return hmac.compare_digest(sig, expected)

    def verify_secret(self, candidate: str | None) -> bool:
        if not candidate:
            return False
        if self.auth_token and _const_eq(candidate, self.auth_token):
            return True
        if self.password and _const_eq(candidate, self.password):
            return True
        return False

    def verify_basic_auth(self, auth_header: str | None) -> bool:
        if not auth_header or not auth_header.lower().startswith("basic "):
            return False
        try:
            decoded = base64.b64decode(auth_header[6:].strip()).decode("utf-8")
        except Exception:
            return False
        if ":" not in decoded:
            return False
        user, pwd = decoded.split(":", 1)
        return self.verify_secret(pwd) or (not pwd and self.verify_secret(user))

    def verify_request(self, request: Request) -> bool:
        if not self.auth_enabled:
            return True
        if self.verify_session_cookie(request.cookies.get(SESSION_COOKIE_NAME)):
            return True
        auth_hdr = request.headers.get("authorization", "")
        if auth_hdr.lower().startswith("bearer "):
            if self.verify_secret(auth_hdr[7:].strip()):
                return True
        if auth_hdr.lower().startswith("basic "):
            if self.verify_basic_auth(auth_hdr):
                return True
        tok_hdr = request.headers.get("x-loglog-token")
        if tok_hdr and self.verify_secret(tok_hdr.strip()):
            return True
        return False

    def is_rate_limited(self, ip: str) -> bool:
        now = time.monotonic()
        bucket = self._failed_logins[ip]
        cutoff = now - _RATE_WINDOW_SECONDS
        while bucket and bucket[0] < cutoff:
            bucket.popleft()
        return len(bucket) >= _MAX_FAILURES_PER_WINDOW

    def record_failure(self, ip: str) -> None:
        now = time.monotonic()
        bucket = self._failed_logins[ip]
        cutoff = now - _RATE_WINDOW_SECONDS
        while bucket and bucket[0] < cutoff:
            bucket.popleft()
        bucket.append(now)

    def clear_failures(self, ip: str) -> None:
        self._failed_logins.pop(ip, None)


def sanitize_root_label(path_str: str) -> str:
    """Keep only the directory basename so host filesystem paths are not disclosed."""
    p = Path(path_str)
    return p.name or "runs"


def sanitize_run_meta(meta: dict[str, Any]) -> dict[str, Any]:
    """Redact local filesystem paths, git remotes, and host details when `hide_code=True`."""
    out = dict(meta)
    for k in ("path", "run_dir"):
        if k in out:
            out[k] = ""
    for k in ("git", "host", "host_info"):
        if k in out:
            out[k] = {}
    if "has_code_patch" in out:
        out["has_code_patch"] = False
    if "has_env" in out:
        out["has_env"] = False
    return out


def sanitize_artifacts(artifacts: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Strip local host filesystem paths from artifact manifests when `hide_code=True`."""
    sanitized: list[dict[str, Any]] = []
    for art in artifacts:
        copy = dict(art)
        entries = copy.get("entries")
        if isinstance(entries, dict):
            clean_entries: dict[str, Any] = {}
            for logical, ent in entries.items():
                if isinstance(ent, dict):
                    ec = dict(ent)
                    ec.pop("source_path", None)
                    uri = ec.get("uri")
                    if isinstance(uri, str) and uri.startswith("file://"):
                        ec["uri"] = f"local://{Path(uri[7:]).name}"
                    clean_entries[logical] = ec
                else:
                    clean_entries[logical] = ent
            copy["entries"] = clean_entries
        sanitized.append(copy)
    return sanitized


def render_login_html(
    *,
    auth_mode: str,
    next_path: str = "/",
    error: str | None = None,
    favicon_svg: str = "",
) -> str:
    """Render a minimal, theme-aware unlock screen for password/token-protected dashboards."""
    label = "Access Password" if auth_mode == "password" else "Access Token" if auth_mode == "token" else "Password or Token"
    placeholder = "Enter password…" if auth_mode == "password" else "Paste access token…"
    safe_next = html.escape(safe_redirect_target(next_path), quote=True)
    err_html = f'<div class="err">{html.escape(error)}</div>' if error else ""
    logo_svg = favicon_svg or (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="36" height="36">'
        '<rect width="64" height="64" rx="14" fill="#1c2433"/>'
        '<path d="M8 15 Q28 21 56 31" fill="none" stroke="#f0b429" stroke-width="8" stroke-linecap="round"/>'
        '<path d="M8 24 Q28 38 56 52" fill="none" stroke="#58a6ff" stroke-width="8.5" stroke-linecap="round"/>'
        "</svg>"
    )
    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex, nofollow" />
<title>Unlock — LogLog</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<style>
  :root {{
    color-scheme: dark light;
    --bg: #0d1117; --card: #161b22; --border: #30363d;
    --text: #e6edf3; --muted: #8b949e; --accent: #2f81f7; --accent-hover: #388bfd;
    --input-bg: #0d1117; --err-bg: rgba(248, 81, 73, 0.14); --err-border: #f85149; --err-text: #ff7b72;
  }}
  @media (prefers-color-scheme: light) {{
    :root {{
      --bg: #f6f8fa; --card: #ffffff; --border: #d0d7de;
      --text: #1f2328; --muted: #656d76; --accent: #0969da; --accent-hover: #0550ae;
      --input-bg: #ffffff; --err-bg: #ffebe9; --err-border: #cf222e; --err-text: #cf222e;
    }}
  }}
  * {{ box-sizing: border-box; }}
  body {{
    margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    padding: 20px; background: var(--bg); color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }}
  .card {{
    width: 100%; max-width: 390px; background: var(--card); border: 1px solid var(--border);
    border-radius: 14px; padding: 28px 26px; box-shadow: 0 12px 32px rgba(0, 0, 0, 0.28);
  }}
  .brand {{ display: flex; align-items: center; gap: 12px; margin-bottom: 18px; }}
  .brand svg {{ width: 36px; height: 36px; flex-shrink: 0; border-radius: 9px; }}
  h1 {{ margin: 0; font-size: 19px; font-weight: 700; letter-spacing: -0.01em; }}
  .sub {{ margin: 2px 0 0; font-size: 13px; color: var(--muted); }}
  label {{ display: block; font-size: 12px; font-weight: 600; color: var(--muted); margin-bottom: 6px; text-transform: uppercase; letter-spacing: 0.04em; }}
  input[type="password"] {{
    width: 100%; padding: 10px 12px; border-radius: 8px; border: 1px solid var(--border);
    background: var(--input-bg); color: var(--text); font-size: 14px; outline: none;
  }}
  input[type="password"]:focus {{ border-color: var(--accent); box-shadow: 0 0 0 3px rgba(47, 129, 247, 0.22); }}
  button {{
    margin-top: 14px; width: 100%; padding: 10px 14px; border: 0; border-radius: 8px;
    background: var(--accent); color: #fff; font-size: 14px; font-weight: 600; cursor: pointer;
  }}
  button:hover {{ background: var(--accent-hover); }}
  .err {{
    margin-bottom: 14px; padding: 9px 11px; border-radius: 8px; font-size: 13px;
    background: var(--err-bg); border: 1px solid var(--err-border); color: var(--err-text);
  }}
  .foot {{ margin-top: 16px; font-size: 12px; color: var(--muted); text-align: center; }}
</style>
</head>
<body>
  <div class="card">
    <div class="brand">
      {logo_svg}
      <div>
        <h1>LogLog</h1>
        <p class="sub">Shared experiment dashboard</p>
      </div>
    </div>
    {err_html}
    <form method="post" action="/api/auth/login">
      <input type="hidden" name="next" value="{safe_next}" />
      <label for="secret">{label}</label>
      <input id="secret" name="secret" type="password" placeholder="{placeholder}" autocomplete="current-password" required autofocus />
      <button type="submit">Unlock Dashboard</button>
    </form>
    <div class="foot">Session stays unlocked in an HttpOnly cookie in this browser.</div>
  </div>
</body>
</html>
"""
