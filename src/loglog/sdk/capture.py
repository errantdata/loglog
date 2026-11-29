"""Fast, fail-safe git code snapshot, Python/CUDA environment, and hardware info capture."""

from __future__ import annotations

import os
import platform
import socket
import subprocess
import sys
from pathlib import Path
from typing import Any

MAX_PATCH_BYTES = 2 * 1024 * 1024  # Cap code.patch at 2 MiB
MAX_UNTRACKED_FILE_BYTES = 256 * 1024
UNTRACKED_EXTS = {".py", ".sh", ".yaml", ".yml", ".toml", ".json", ".cfg", ".ini", ".md"}


def _run_cmd(args: list[str], cwd: Path | None = None, timeout: float = 3.0) -> str | None:
    try:
        proc = subprocess.run(
            args,
            cwd=str(cwd) if cwd else None,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=timeout,
            check=False,
        )
        if proc.returncode == 0:
            return proc.stdout
    except Exception:
        pass
    return None


def capture_git_snapshot(
    cwd: str | os.PathLike[str] | None = None,
    include_untracked: bool = False,
) -> tuple[dict[str, Any], str]:
    """Capture git HEAD, branch, remote, status, and dirty diff patch.

    Never raises if `cwd` is not inside a git repository.
    """
    workdir = Path(cwd or os.getcwd()).resolve()
    top = _run_cmd(["git", "rev-parse", "--show-toplevel"], cwd=workdir)
    if not top:
        return {"in_git_repo": False}, ""
    repo_root = Path(top.strip())
    head = (_run_cmd(["git", "rev-parse", "HEAD"], cwd=repo_root) or "").strip()
    branch = (_run_cmd(["git", "rev-parse", "--abbrev-ref", "HEAD"], cwd=repo_root) or "").strip()
    remote = (_run_cmd(["git", "remote", "get-url", "origin"], cwd=repo_root) or "").strip()
    subject = (_run_cmd(["git", "log", "-1", "--pretty=%s"], cwd=repo_root) or "").strip()
    status_out = (_run_cmd(["git", "status", "--porcelain"], cwd=repo_root) or "").strip()
    dirty = bool(status_out)

    diff_text = _run_cmd(["git", "diff", "HEAD"], cwd=repo_root, timeout=5.0) or ""
    if not diff_text and not head:
        diff_text = _run_cmd(["git", "diff"], cwd=repo_root, timeout=5.0) or ""

    parts: list[str] = [
        "# LogLog Code Snapshot",
        f"# repo: {repo_root}",
        f"# commit: {head or 'unborn'}",
        f"# branch: {branch or 'unknown'}",
        f"# remote: {remote or 'none'}",
        f"# subject: {subject}",
        f"# dirty: {dirty}",
        "",
    ]
    if diff_text:
        parts.append(diff_text)

    if include_untracked and status_out:
        untracked_lines = [ln[3:] for ln in status_out.splitlines() if ln.startswith("?? ")]
        for rel in untracked_lines[:40]:
            fp = repo_root / rel
            if not fp.is_file():
                continue
            if fp.suffix.lower() not in UNTRACKED_EXTS:
                continue
            try:
                if fp.stat().st_size > MAX_UNTRACKED_FILE_BYTES:
                    continue
                content = fp.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            lines = content.splitlines()
            parts.append(f"\ndiff --git a/{rel} b/{rel}")
            parts.append("new file mode 100644")
            parts.append("--- /dev/null")
            parts.append(f"+++ b/{rel}")
            parts.append(f"@@ -0,0 +1,{len(lines)} @@")
            parts.extend(f"+{ln}" for ln in lines)

    patch = "\n".join(parts)
    if len(patch.encode("utf-8", errors="ignore")) > MAX_PATCH_BYTES:
        patch = patch[:MAX_PATCH_BYTES] + "\n\n# ... [truncated by LogLog at 2 MiB]\n"

    info = {
        "in_git_repo": True,
        "repo_root": str(repo_root),
        "commit": head,
        "branch": branch,
        "remote": remote,
        "subject": subject,
        "dirty": dirty,
        "patch_bytes": len(patch.encode("utf-8", errors="ignore")),
    }
    return info, patch


def capture_host_info() -> dict[str, Any]:
    """Fast local host / Python / GPU metadata capture (never imports torch if absent)."""
    info: dict[str, Any] = {
        "host": socket.gethostname(),
        "os": platform.platform(),
        "python": platform.python_version(),
        "executable": sys.executable,
        "pid": os.getpid(),
        "cwd": os.getcwd(),
        "cmd": list(sys.argv),
    }
    # Read torch/cuda versions ONLY if torch is already imported (avoid 1s+ cold import cost)
    torch_mod = sys.modules.get("torch")
    if torch_mod is not None:
        info["torch"] = getattr(torch_mod, "__version__", None)
        cuda_mod = getattr(torch_mod, "version", None)
        if cuda_mod is not None:
            info["cuda"] = getattr(cuda_mod, "cuda", None)

    # Fast GPU discovery via nvidia-smi (if present)
    smi = _run_cmd(
        ["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader"],
        timeout=1.5,
    )
    if smi:
        gpus = [ln.strip() for ln in smi.strip().splitlines() if ln.strip()]
        if gpus:
            info["gpu_count"] = len(gpus)
            info["gpu"] = gpus[0]
            info["gpus"] = gpus
    return info


def capture_env_freeze() -> str:
    """Capture installed Python packages via importlib.metadata (instant, zero subprocess overhead)."""
    lines = [
        f"# python={platform.python_version()}",
        f"# executable={sys.executable}",
        f"# platform={platform.platform()}",
        f"# host={socket.gethostname()}",
    ]
    torch_mod = sys.modules.get("torch")
    if torch_mod is not None:
        lines.append(f"# torch={getattr(torch_mod, '__version__', 'unknown')}")
        cuda_ver = getattr(getattr(torch_mod, "version", None), "cuda", None)
        if cuda_ver:
            lines.append(f"# cuda={cuda_ver}")
    lines.append("")
    try:
        from importlib import metadata

        pkgs: dict[str, str] = {}
        for dist in metadata.distributions():
            name = dist.metadata.get("Name") if dist.metadata else None
            if name:
                pkgs[name] = dist.version or ""
        for name in sorted(pkgs, key=str.lower):
            lines.append(f"{name}=={pkgs[name]}")
    except Exception:
        pass
    return "\n".join(lines) + "\n"
