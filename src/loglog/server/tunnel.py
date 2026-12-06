"""Zero-account public HTTPS tunnel manager for `loglog serve --share`.

Supports:
- `cloudflare`: Cloudflare Quick Tunnels (`trycloudflare.com`) — free, no account required.
  Uses an installed `cloudflared` binary or auto-downloads the official release once into
  `~/.cache/loglog/bin/`.
- `ssh`: Accountless SSH reverse tunnel via `localhost.run` (`*.lhr.life`) — requires only
  the system `ssh` client, zero third-party binary download.
- `auto` (default): Tries `cloudflare` first, then falls back cleanly to `ssh`.
"""

from __future__ import annotations

import os
import platform
import re
import shutil
import socket
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

TunnelProvider = Literal["auto", "cloudflare", "ssh"]

_ANSI_RE = re.compile(r"\x1b\[[0-9;]*[a-zA-Z]")
_CLOUDFLARE_URL_RE = re.compile(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com\b")
_SSH_LHR_URL_RE = re.compile(r"https://([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)\.(lhr\.life|localhost\.run)\b")
_SSH_RESERVED_SUBDOMAINS = {"admin", "www", "docs", "api", "app", "status", "twitter"}

_CLOUDFLARED_BASE_URL = "https://github.com/cloudflare/cloudflared/releases/latest/download"


class TunnelError(RuntimeError):
    """Raised when a public tunnel cannot be established."""


def cache_bin_dir() -> Path:
    """Return user cache directory for helper binaries (`~/.cache/loglog/bin`)."""
    custom = os.environ.get("LOGLOG_CACHE_DIR")
    if custom:
        return Path(custom).expanduser().resolve() / "bin"
    xdg = os.environ.get("XDG_CACHE_HOME")
    if xdg:
        return Path(xdg).expanduser().resolve() / "loglog" / "bin"
    return Path.home() / ".cache" / "loglog" / "bin"


def cloudflared_asset_name(system: str | None = None, machine: str | None = None) -> tuple[str, bool]:
    """Return `(release_asset_filename, is_tar_gz)` for the current OS/arch."""
    sys_name = (system or platform.system()).lower()
    arch = (machine or platform.machine()).lower()

    if arch in ("x86_64", "amd64", "x64"):
        norm_arch = "amd64"
    elif arch in ("aarch64", "arm64"):
        norm_arch = "arm64"
    elif arch.startswith("armv7") or arch == "arm":
        norm_arch = "arm"
    elif arch in ("i386", "i686", "x86"):
        norm_arch = "386"
    else:
        raise TunnelError(f"Unsupported CPU architecture for cloudflared: {arch}")

    if sys_name == "linux":
        return f"cloudflared-linux-{norm_arch}", False
    if sys_name == "darwin":
        if norm_arch not in ("amd64", "arm64"):
            raise TunnelError(f"Unsupported macOS architecture for cloudflared: {arch}")
        return f"cloudflared-darwin-{norm_arch}.tgz", True
    if sys_name == "windows":
        if norm_arch not in ("amd64", "386"):
            raise TunnelError(f"Unsupported Windows architecture for cloudflared: {arch}")
        return f"cloudflared-windows-{norm_arch}.exe", False

    raise TunnelError(f"Unsupported OS for cloudflared: {sys_name}")


def ensure_cloudflared(log_fn=print) -> Path:
    """Locate an installed `cloudflared` binary, or download it once to the cache."""
    found = shutil.which("cloudflared")
    if found:
        return Path(found)

    bin_dir = cache_bin_dir()
    exe_name = "cloudflared.exe" if platform.system().lower() == "windows" else "cloudflared"
    cached = bin_dir / exe_name
    if cached.is_file() and os.access(cached, os.X_OK):
        return cached

    asset, is_tgz = cloudflared_asset_name()
    url = f"{_CLOUDFLARED_BASE_URL}/{asset}"
    bin_dir.mkdir(parents=True, exist_ok=True)
    log_fn(f"Downloading cloudflared ({asset}) for zero-account HTTPS tunnel (one-time)...")

    req = urllib.request.Request(url, headers={"User-Agent": "loglog-ml"})
    fd, tmp_path_str = tempfile.mkstemp(prefix=".cloudflared-", dir=str(bin_dir))
    os.close(fd)
    tmp_path = Path(tmp_path_str)

    try:
        with urllib.request.urlopen(req, timeout=60) as resp, tmp_path.open("wb") as out:
            shutil.copyfileobj(resp, out)

        if is_tgz:
            extract_fd, extract_path_str = tempfile.mkstemp(prefix=".cloudflared-bin-", dir=str(bin_dir))
            os.close(extract_fd)
            extract_path = Path(extract_path_str)
            try:
                with tarfile.open(tmp_path, "r:gz") as tf:
                    member = next(
                        (m for m in tf.getmembers() if m.isfile() and Path(m.name).name == "cloudflared"),
                        None,
                    )
                    if member is None:
                        raise TunnelError("Downloaded cloudflared archive did not contain `cloudflared` binary")
                    src = tf.extractfile(member)
                    if src is None:
                        raise TunnelError("Failed to read `cloudflared` from archive")
                    with src, extract_path.open("wb") as out:
                        shutil.copyfileobj(src, out)
                if platform.system().lower() != "windows":
                    extract_path.chmod(extract_path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
                os.replace(extract_path, cached)
            except Exception:
                extract_path.unlink(missing_ok=True)
                raise
            finally:
                tmp_path.unlink(missing_ok=True)
        else:
            if platform.system().lower() != "windows":
                tmp_path.chmod(tmp_path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
            os.replace(tmp_path, cached)
    except Exception as exc:
        tmp_path.unlink(missing_ok=True)
        raise TunnelError(f"Failed to download cloudflared from {url}: {exc}") from exc

    return cached


def extract_tunnel_url(line: str, provider: Literal["cloudflare", "ssh"]) -> str | None:
    """Parse a public HTTPS URL from a line of tunnel process output."""
    clean = _ANSI_RE.sub("", line)
    if provider == "cloudflare":
        m = _CLOUDFLARE_URL_RE.search(clean)
        return m.group(0) if m else None
    for m in _SSH_LHR_URL_RE.finditer(clean):
        sub = m.group(1).lower()
        if sub not in _SSH_RESERVED_SUBDOMAINS:
            return m.group(0)
    return None


def wait_for_local_port(host: str, port: int, timeout: float = 15.0) -> bool:
    """Wait until the local HTTP server begins accepting TCP connections."""
    target = "127.0.0.1" if host in ("0.0.0.0", "::", "") else host
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with socket.create_connection((target, port), timeout=0.5):
                return True
        except OSError:
            time.sleep(0.1)
    return False


@dataclass
class ActiveTunnel:
    """Running background tunnel subprocess with clean termination."""

    provider: Literal["cloudflare", "ssh"]
    public_url: str
    process: subprocess.Popen[str]
    _drain_thread: threading.Thread | None = field(default=None, repr=False)
    _stopped: bool = field(default=False, repr=False)

    @property
    def label(self) -> str:
        if self.provider == "cloudflare":
            return "Cloudflare Quick Tunnel (free · no account)"
        return "SSH Reverse Tunnel via localhost.run (free · no account)"

    def stop(self) -> None:
        if self._stopped:
            return
        self._stopped = True
        proc = self.process
        if proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=3.0)
            except Exception:
                try:
                    proc.kill()
                    proc.wait(timeout=2.0)
                except Exception:
                    pass


def _spawn_and_wait_for_url(
    cmd: list[str],
    provider: Literal["cloudflare", "ssh"],
    timeout: float = 30.0,
) -> ActiveTunnel:
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
    )

    found_url: list[str] = []
    recent_lines: list[str] = []
    url_ready = threading.Event()
    conn_ready = threading.Event()
    if provider != "cloudflare":
        conn_ready.set()

    def _reader() -> None:
        assert proc.stdout is not None
        try:
            for line in proc.stdout:
                stripped = line.strip()
                if stripped and len(recent_lines) < 40:
                    recent_lines.append(stripped)
                if not url_ready.is_set():
                    url = extract_tunnel_url(line, provider)
                    if url:
                        found_url.append(url)
                        url_ready.set()
                if provider == "cloudflare" and not conn_ready.is_set():
                    if "registered tunnel connection" in line.lower():
                        conn_ready.set()
        except Exception:
            pass
        finally:
            url_ready.set()
            conn_ready.set()

    reader = threading.Thread(target=_reader, name=f"loglog-tunnel-{provider}", daemon=True)
    reader.start()

    url_ready.wait(timeout=timeout)
    if found_url:
        # Wait briefly for cloudflared to finish registering an edge connection so the link
        # works immediately when clicked (and doesn't trigger local DNS negative caching).
        conn_ready.wait(timeout=min(8.0, timeout))
        return ActiveTunnel(provider=provider, public_url=found_url[0], process=proc, _drain_thread=reader)

    # Timed out or exited before emitting a URL — terminate cleanly
    if proc.poll() is None:
        try:
            proc.terminate()
            proc.wait(timeout=2.0)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
    tail = " | ".join(recent_lines[-4:]) if recent_lines else "no output"
    raise TunnelError(f"{provider} tunnel did not return a public URL within {timeout:.0f}s ({tail})")


def start_tunnel(
    port: int,
    *,
    host: str = "127.0.0.1",
    provider: TunnelProvider = "auto",
    timeout: float = 30.0,
    log_fn=print,
) -> ActiveTunnel:
    """Start a free, zero-account public HTTPS tunnel pointing to `http://127.0.0.1:<port>`."""
    target_host = "127.0.0.1" if host in ("0.0.0.0", "::", "") else host
    order: list[Literal["cloudflare", "ssh"]]
    if provider == "cloudflare":
        order = ["cloudflare"]
    elif provider == "ssh":
        order = ["ssh"]
    else:
        order = ["cloudflare", "ssh"]

    errors: list[str] = []
    for prov in order:
        try:
            if prov == "cloudflare":
                binary = ensure_cloudflared(log_fn=log_fn)
                cmd = [
                    str(binary),
                    "tunnel",
                    "--no-autoupdate",
                    "--url",
                    f"http://{target_host}:{port}",
                ]
                return _spawn_and_wait_for_url(cmd, "cloudflare", timeout=timeout)
            else:
                ssh_bin = shutil.which("ssh")
                if not ssh_bin:
                    raise TunnelError("`ssh` executable not found on PATH")
                cmd = [
                    ssh_bin,
                    "-T",
                    "-n",
                    "-o",
                    "BatchMode=yes",
                    "-o",
                    "PubkeyAuthentication=no",
                    "-o",
                    "PasswordAuthentication=no",
                    "-o",
                    "KbdInteractiveAuthentication=no",
                    "-o",
                    "StrictHostKeyChecking=accept-new",
                    "-o",
                    "ServerAliveInterval=30",
                    "-o",
                    "ServerAliveCountMax=3",
                    "-o",
                    "ExitOnForwardFailure=yes",
                    "-R",
                    f"80:{target_host}:{port}",
                    "nokey@localhost.run",
                ]
                return _spawn_and_wait_for_url(cmd, "ssh", timeout=timeout)
        except Exception as exc:
            errors.append(f"{prov}: {exc}")
            if provider == "auto" and prov == "cloudflare":
                log_fn(f"Cloudflare Quick Tunnel unavailable ({exc}); falling back to SSH tunnel (localhost.run)...")

    raise TunnelError("Unable to start public tunnel — " + "; ".join(errors))


def format_share_banner(
    tunnel: ActiveTunnel,
    *,
    auth_token: str | None = None,
    password_set: bool = False,
    read_only: bool = True,
    hide_code: bool = True,
) -> str:
    """Format a clean, readable terminal banner for a shared LogLog session."""
    lines = [
        "",
        "========================================================================",
        f"  LogLog Public Share Ready — {tunnel.label}",
        "========================================================================",
    ]
    if auth_token:
        lines.append(f"  Share URL:  {tunnel.public_url}/?token={auth_token}")
        lines.append(f"  Base URL:   {tunnel.public_url}")
        lines.append("  Access:     Token-protected (one-click link sets HttpOnly cookie & strips token)")
    elif password_set:
        lines.append(f"  Share URL:  {tunnel.public_url}")
        lines.append("  Access:     Password-protected (unlock prompt in browser)")
    else:
        lines.append(f"  Share URL:  {tunnel.public_url}")
        lines.append("  WARNING:    Public unauthenticated access enabled (--no-auth)!")

    safeguards: list[str] = []
    safeguards.append("read-only" if read_only else "writes enabled (--allow-writes)")
    safeguards.append("code & paths hidden" if hide_code else "code & paths exposed (--expose-code)")
    lines.append(f"  Safeguards: {' · '.join(safeguards)}")
    lines.append("  Note:       Ephemeral URL (changes on restart). Press Ctrl+C to stop.")
    lines.append("========================================================================")
    lines.append("")
    return "\n".join(lines)


def start_tunnel_async(
    *,
    host: str,
    port: int,
    provider: TunnelProvider,
    auth_token: str | None,
    password_set: bool,
    read_only: bool,
    hide_code: bool,
    stop_event: threading.Event,
    tunnel_holder: list[ActiveTunnel],
) -> threading.Thread:
    """Start the tunnel in a background thread once the local server port is accepting connections."""

    def _worker() -> None:
        if not wait_for_local_port(host, port, timeout=15.0):
            if not stop_event.is_set():
                print("[loglog] Share tunnel skipped: local server did not bind in time.", file=sys.stderr)
            return
        if stop_event.is_set():
            return
        try:
            tunnel = start_tunnel(port=port, host=host, provider=provider, log_fn=print)
        except Exception as exc:
            if not stop_event.is_set():
                print(f"\n[loglog] Could not open public share tunnel: {exc}", file=sys.stderr)
                print("[loglog] Local server is still running locally.", file=sys.stderr)
            return
        if stop_event.is_set():
            tunnel.stop()
            return
        tunnel_holder.append(tunnel)
        print(
            format_share_banner(
                tunnel,
                auth_token=auth_token,
                password_set=password_set,
                read_only=read_only,
                hide_code=hide_code,
            ),
            flush=True,
        )

    t = threading.Thread(target=_worker, name="loglog-share-starter", daemon=True)
    t.start()
    return t
