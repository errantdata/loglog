"""Plain on-disk directory layout, atomic JSON helpers, and SHA-256 content-addressed blobs."""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import secrets
import shutil
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

DEFAULT_BLOB_MAX_BYTES = 50 * 1024 * 1024  # 50 MiB threshold for 2-tier artifacts
FAST_HASH_CHUNK_BYTES = 1024 * 1024  # 1 MiB chunk for hashing


def sanitize_segment(name: str, default: str = "default") -> str:
    """Make a safe filesystem path segment while keeping it human-readable."""
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "-", str(name or "").strip()).strip(".-")
    return cleaned or default


def generate_run_id() -> str:
    """Generate a compact 8-character lowercase alphanumeric run ID (W&B compatible)."""
    alphabet = "0123456789abcdefghijklmnopqrstuvwxyz"
    return "".join(secrets.choice(alphabet) for _ in range(8))


def resolve_root_dir(base_dir: str | os.PathLike[str] | None = None) -> Path:
    """Resolve the `.loglog` root directory.

    If `base_dir` is provided:
      - If its name is already `.loglog`, use it directly.
      - Otherwise use `<base_dir>/.loglog`.
    Otherwise check `LOGLOG_DIR`, then `WANDB_DIR`, then `./.loglog`.
    """
    raw = (
        str(base_dir)
        if base_dir is not None
        else os.environ.get("LOGLOG_DIR") or os.environ.get("WANDB_DIR") or "."
    )
    path = Path(raw).expanduser().resolve()
    if path.name == ".loglog":
        return path
    return path / ".loglog"


def json_sanitize(obj: Any) -> Any:
    """Recursively convert Python/PyTorch/NumPy/dataclass/Path objects to JSON-safe values."""
    if obj is None or isinstance(obj, (bool, int, str)):
        return obj
    if isinstance(obj, float):
        if math.isnan(obj):
            return None
        if math.isinf(obj):
            return "Infinity" if obj > 0 else "-Infinity"
        return obj
    if isinstance(obj, Path):
        return str(obj)
    if isinstance(obj, (bytes, bytearray)):
        return obj.decode("utf-8", errors="replace")
    if isinstance(obj, dict):
        return {str(k): json_sanitize(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple, set)):
        return [json_sanitize(v) for v in obj]
    # 0-d PyTorch / NumPy / JAX scalar
    if hasattr(obj, "item") and callable(obj.item):
        try:
            shape = getattr(obj, "shape", ())
            if shape == () or shape == (1,):
                return json_sanitize(obj.item())
        except Exception:
            pass
    if hasattr(obj, "tolist") and callable(obj.tolist):
        try:
            size = getattr(obj, "size", None)
            if callable(size):
                size = getattr(obj, "numel", lambda: 0)()
            if size is not None and size <= 4096:
                return json_sanitize(obj.tolist())
            return f"<{type(obj).__name__} shape={getattr(obj, 'shape', '?')}>"
        except Exception:
            pass
    # Dataclass or argparse.Namespace or OmegaConf
    if hasattr(obj, "__dataclass_fields__"):
        return {k: json_sanitize(getattr(obj, k)) for k in obj.__dataclass_fields__}
    if hasattr(obj, "__dict__") and not isinstance(obj, type):
        # OmegaConf DictConfig check
        mod = type(obj).__module__
        if mod.startswith("omegaconf"):
            try:
                from omegaconf import OmegaConf

                return json_sanitize(OmegaConf.to_container(obj, resolve=True))
            except Exception:
                pass
        try:
            return {
                str(k): json_sanitize(v)
                for k, v in vars(obj).items()
                if not str(k).startswith("_")
            }
        except Exception:
            pass
    return str(obj)


def atomic_write_json(path: Path, payload: Any, indent: int = 2) -> None:
    """Atomically write JSON to disk so concurrent readers never observe partial files."""
    path.parent.mkdir(parents=True, exist_ok=True)
    data = json.dumps(json_sanitize(payload), indent=indent, ensure_ascii=False, sort_keys=False) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(data)
            f.flush()
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def atomic_write_text(path: Path, text: str) -> None:
    """Atomically write UTF-8 text to disk."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
            f.flush()
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def read_json_safe(path: Path, default: Any = None) -> Any:
    """Read a JSON file returning `default` if missing or invalid."""
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, json.JSONDecodeError):
        return default


def sha256_file(path: Path, max_full_bytes: int | None = None) -> tuple[str, bool]:
    """Compute SHA-256 of a file.

    If `max_full_bytes` is set and the file exceeds it, computes a fast deterministic
    fingerprint over (size + first 1 MiB + middle 1 MiB + last 1 MiB) and returns
    `(hex_digest, is_partial=True)`. Otherwise returns `(full_sha256, False)`.
    """
    size = path.stat().st_size
    h = hashlib.sha256()
    if max_full_bytes is not None and size > max_full_bytes:
        h.update(f"loglog-partial-v1:{size}:".encode("ascii"))
        with open(path, "rb") as f:
            h.update(f.read(FAST_HASH_CHUNK_BYTES))
            mid = max(0, (size // 2) - (FAST_HASH_CHUNK_BYTES // 2))
            f.seek(mid)
            h.update(f.read(FAST_HASH_CHUNK_BYTES))
            tail = max(0, size - FAST_HASH_CHUNK_BYTES)
            f.seek(tail)
            h.update(f.read(FAST_HASH_CHUNK_BYTES))
        return h.hexdigest(), True

    with open(path, "rb") as f:
        while True:
            chunk = f.read(FAST_HASH_CHUNK_BYTES)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest(), False


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class BlobStore:
    """Deduplicated content-addressed blob storage under `.loglog/blobs/sha256/`."""

    def __init__(self, root_dir: Path, max_blob_bytes: int | None = None) -> None:
        self.root_dir = Path(root_dir)
        self.blobs_dir = self.root_dir / "blobs" / "sha256"
        env_mb = os.environ.get("LOGLOG_BLOB_MAX_MB")
        if max_blob_bytes is not None:
            self.max_blob_bytes = max_blob_bytes
        elif env_mb:
            try:
                self.max_blob_bytes = int(float(env_mb) * 1024 * 1024)
            except ValueError:
                self.max_blob_bytes = DEFAULT_BLOB_MAX_BYTES
        else:
            self.max_blob_bytes = DEFAULT_BLOB_MAX_BYTES

    def blob_path(self, digest: str) -> Path:
        return self.blobs_dir / digest[:2] / digest

    def put_bytes(self, data: bytes) -> str:
        digest = sha256_bytes(data)
        target = self.blob_path(digest)
        if target.exists():
            return digest
        target.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(prefix=".blob.", dir=str(target.parent))
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(data)
            os.replace(tmp_name, target)
        except Exception:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise
        return digest

    def put_file(self, src: Path) -> dict[str, Any]:
        """Store a file verbatim if <= `max_blob_bytes`, else record a manifest reference."""
        src = Path(src).resolve()
        size = src.stat().st_size
        if size <= self.max_blob_bytes:
            digest, _ = sha256_file(src)
            target = self.blob_path(digest)
            if not target.exists():
                target.parent.mkdir(parents=True, exist_ok=True)
                fd, tmp_name = tempfile.mkstemp(prefix=".blob.", dir=str(target.parent))
                os.close(fd)
                try:
                    shutil.copy2(src, tmp_name)
                    os.replace(tmp_name, target)
                except Exception:
                    try:
                        os.unlink(tmp_name)
                    except OSError:
                        pass
                    raise
            return {
                "storage": "blob",
                "sha256": digest,
                "partial_hash": False,
                "size": size,
                "source_path": str(src),
            }

        # Tier 2: large file -> immutable manifest entry without duplicating bytes
        digest, partial = sha256_file(src, max_full_bytes=self.max_blob_bytes)
        return {
            "storage": "manifest",
            "sha256": digest,
            "partial_hash": partial,
            "size": size,
            "source_path": str(src),
        }

    def materialize_file(self, entry: dict[str, Any], dest: Path) -> Path:
        """Restore a blob-stored or manifest-referenced file to `dest`."""
        dest.parent.mkdir(parents=True, exist_ok=True)
        if entry.get("storage") == "blob":
            src = self.blob_path(entry["sha256"])
            shutil.copy2(src, dest)
            return dest
        src_path = entry.get("source_path")
        if src_path and Path(src_path).exists():
            shutil.copy2(src_path, dest)
            return dest
        raise FileNotFoundError(
            f"Manifest artifact file unavailable at {src_path!r} (sha256={entry.get('sha256')})"
        )


@dataclass
class RunPaths:
    """Concrete file paths inside a single `.loglog/<project>/<run_id>/` directory."""

    root_dir: Path
    project: str
    run_id: str

    @property
    def project_dir(self) -> Path:
        return self.root_dir / sanitize_segment(self.project, "default")

    @property
    def run_dir(self) -> Path:
        return self.project_dir / sanitize_segment(self.run_id)

    @property
    def meta_file(self) -> Path:
        return self.run_dir / "meta.json"

    @property
    def config_file(self) -> Path:
        return self.run_dir / "config.json"

    @property
    def summary_file(self) -> Path:
        return self.run_dir / "summary.json"

    @property
    def metrics_file(self) -> Path:
        return self.run_dir / "metrics.jsonl"

    @property
    def parquet_file(self) -> Path:
        return self.run_dir / "metrics.parquet"

    @property
    def code_patch_file(self) -> Path:
        return self.run_dir / "code.patch"

    @property
    def env_file(self) -> Path:
        return self.run_dir / "env.txt"

    @property
    def artifacts_file(self) -> Path:
        return self.run_dir / "artifacts.json"

    @property
    def alerts_file(self) -> Path:
        return self.run_dir / "alerts.jsonl"

    @property
    def media_dir(self) -> Path:
        return self.run_dir / "media"

    def ensure_dirs(self) -> None:
        self.run_dir.mkdir(parents=True, exist_ok=True)
        self.media_dir.mkdir(parents=True, exist_ok=True)
