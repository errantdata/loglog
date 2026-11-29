"""W&B-compatible data types: Artifact, Table, Image, Html, Histogram, plot, AlertLevel."""

from __future__ import annotations

import enum
import io
import json
import math
import os
import shutil
import tempfile
from collections.abc import Iterable, Sequence
from pathlib import Path
from typing import Any

from loglog.storage.layout import BlobStore, json_sanitize


class AlertLevel(str, enum.Enum):
    INFO = "INFO"
    WARN = "WARN"
    ERROR = "ERROR"


class Settings:
    """Lightweight W&B Settings compatibility shim."""

    def __init__(self, **kwargs: Any) -> None:
        for k, v in kwargs.items():
            setattr(self, k, v)

    def to_dict(self) -> dict[str, Any]:
        return dict(self.__dict__)


class Table:
    """W&B-compatible tabular data object persisted as JSON in `media/`."""

    def __init__(
        self,
        columns: Sequence[str] | None = None,
        data: Sequence[Sequence[Any]] | None = None,
        dataframe: Any = None,
        optional: bool = True,
        allow_mixed_types: bool = False,
    ) -> None:
        self.optional = optional
        self.allow_mixed_types = allow_mixed_types
        if dataframe is not None:
            self.columns = [str(c) for c in list(dataframe.columns)]
            self.data: list[list[Any]] = [
                [json_sanitize(v) for v in row] for row in dataframe.values.tolist()
            ]
        else:
            self.columns = [str(c) for c in (columns or [])]
            self.data = [[json_sanitize(v) for v in row] for row in (data or [])]

    def add_data(self, *args: Any) -> None:
        if self.columns and len(args) != len(self.columns):
            raise ValueError(
                f"Expected {len(self.columns)} columns ({self.columns}), got {len(args)} values"
            )
        self.data.append([json_sanitize(v) for v in args])

    def add_column(self, name: str, data: Sequence[Any], allow_mixed_types: bool = False) -> None:
        self.columns.append(str(name))
        vals = [json_sanitize(v) for v in data]
        if not self.data:
            self.data = [[v] for v in vals]
            return
        if len(vals) != len(self.data):
            raise ValueError(f"Column length {len(vals)} != table row count {len(self.data)}")
        for row, v in zip(self.data, vals):
            row.append(v)

    def get_column(self, name: str) -> list[Any]:
        idx = self.columns.index(name)
        return [row[idx] for row in self.data]

    def iterrows(self) -> Iterable[tuple[int, list[Any]]]:
        return enumerate(self.data)

    def to_dict(self) -> dict[str, Any]:
        return {"_type": "table", "columns": self.columns, "data": self.data}


class Image:
    """W&B-compatible Image wrapper accepting file paths, PIL Images, NumPy arrays, or Torch tensors."""

    def __init__(
        self,
        data_or_path: Any,
        mode: str | None = None,
        caption: str | None = None,
        grouping: int | None = None,
        classes: Any = None,
        boxes: Any = None,
        masks: Any = None,
        file_type: str | None = None,
    ) -> None:
        self.data_or_path = data_or_path
        self.mode = mode
        self.caption = caption
        self.file_type = file_type or "png"

    def save_to(self, dest_path: Path) -> Path:
        """Persist image to `dest_path`, returning actual path written."""
        dest_path.parent.mkdir(parents=True, exist_ok=True)
        src = self.data_or_path
        if isinstance(src, (str, os.PathLike)):
            p = Path(src)
            if p.exists():
                ext = p.suffix or f".{self.file_type}"
                out = dest_path.with_suffix(ext)
                shutil.copy2(p, out)
                return out
            raise FileNotFoundError(f"Image file not found: {p}")

        # PIL Image
        if hasattr(src, "save") and callable(src.save) and hasattr(src, "size"):
            out = dest_path.with_suffix(f".{self.file_type}")
            src.save(out)
            return out

        # PyTorch Tensor / NumPy array -> convert via PIL if available
        arr = src
        if hasattr(arr, "detach") and callable(arr.detach):
            arr = arr.detach().cpu().numpy()
        try:
            import numpy as np  # type: ignore[import-not-found]
            from PIL import Image as PILImage  # type: ignore[import-not-found]

            arr = np.asarray(arr)
            if arr.ndim == 3 and arr.shape[0] in (1, 3, 4) and arr.shape[2] not in (1, 3, 4):
                arr = np.transpose(arr, (1, 2, 0))
            if arr.ndim == 3 and arr.shape[2] == 1:
                arr = arr[:, :, 0]
            if np.issubdtype(arr.dtype, np.floating):
                if arr.max() <= 1.0 and arr.min() >= 0.0:
                    arr = (arr * 255.0).clip(0, 255).astype(np.uint8)
                else:
                    arr = arr.clip(0, 255).astype(np.uint8)
            else:
                arr = arr.astype(np.uint8)
            img = PILImage.fromarray(arr, mode=self.mode)
            out = dest_path.with_suffix(f".{self.file_type}")
            img.save(out)
            return out
        except Exception:
            # Fallback: save metadata JSON if Pillow isn't installed
            out = dest_path.with_suffix(".json")
            out.write_text(
                json.dumps(
                    {
                        "_type": "image_placeholder",
                        "caption": self.caption,
                        "source_type": type(src).__name__,
                    },
                    indent=2,
                ),
                encoding="utf-8",
            )
            return out


class Html:
    """W&B-compatible HTML snippet or file wrapper."""

    def __init__(self, data: str | os.PathLike[str] | io.IOBase, inject: bool = True) -> None:
        self.inject = inject
        if isinstance(data, os.PathLike):
            self.html = Path(data).read_text(encoding="utf-8")
        elif isinstance(data, io.IOBase):
            self.html = str(data.read())
        elif isinstance(data, str) and len(data) < 512 and "\n" not in data and Path(data).is_file():
            self.html = Path(data).read_text(encoding="utf-8")
        else:
            self.html = str(data)


class Histogram:
    """W&B-compatible Histogram summary object."""

    def __init__(
        self,
        sequence: Any = None,
        np_histogram: tuple[Any, Any] | None = None,
        num_bins: int = 64,
    ) -> None:
        if np_histogram is not None:
            counts, bins = np_histogram
            self.histogram = [float(x) for x in counts]
            self.bins = [float(x) for x in bins]
            return
        vals: list[float] = []
        if sequence is not None:
            seq = sequence
            if hasattr(seq, "detach") and callable(seq.detach):
                seq = seq.detach().cpu().reshape(-1).tolist()
            elif hasattr(seq, "ravel") and callable(seq.ravel):
                seq = seq.ravel().tolist()
            for v in seq:
                fv = float(v)
                if not math.isnan(fv) and not math.isinf(fv):
                    vals.append(fv)
        if not vals:
            self.histogram = []
            self.bins = []
            return
        lo, hi = min(vals), max(vals)
        n_bins = max(1, min(int(num_bins), 512))
        if hi == lo:
            self.histogram = [float(len(vals))]
            self.bins = [lo, hi + 1e-6]
            return
        width = (hi - lo) / n_bins
        bins = [lo + i * width for i in range(n_bins + 1)]
        counts = [0.0] * n_bins
        for v in vals:
            idx = int((v - lo) / width)
            if idx >= n_bins:
                idx = n_bins - 1
            counts[idx] += 1.0
        self.histogram = counts
        self.bins = bins

    def to_dict(self) -> dict[str, Any]:
        return {"_type": "histogram", "values": self.histogram, "bins": self.bins}


class CustomChart:
    """Serializable custom chart produced by `loglog.plot.*` (e.g. `wandb.plot.bar`)."""

    def __init__(
        self,
        chart_type: str,
        table: Table,
        fields: dict[str, Any],
        title: str | None = None,
    ) -> None:
        self.chart_type = chart_type
        self.table = table
        self.fields = fields
        self.title = title or ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "_type": "plot",
            "chart_type": self.chart_type,
            "title": self.title,
            "fields": json_sanitize(self.fields),
            "table": self.table.to_dict(),
        }


class _PlotNamespace:
    """W&B-compatible `wandb.plot.*` helper namespace."""

    @staticmethod
    def bar(table: Table, label: str, value: str, title: str | None = None, split_table: bool = False) -> CustomChart:
        return CustomChart("bar", table, {"label": label, "value": value}, title=title)

    @staticmethod
    def line(table: Table, x: str, y: str, stroke: str | None = None, title: str | None = None, split_table: bool = False) -> CustomChart:
        return CustomChart("line", table, {"x": x, "y": y, "stroke": stroke}, title=title)

    @staticmethod
    def scatter(table: Table, x: str, y: str, title: str | None = None, split_table: bool = False) -> CustomChart:
        return CustomChart("scatter", table, {"x": x, "y": y}, title=title)

    @staticmethod
    def histogram(table: Table, value: str, title: str | None = None, split_table: bool = False) -> CustomChart:
        return CustomChart("histogram", table, {"value": value}, title=title)


plot = _PlotNamespace()


class Artifact:
    """W&B-compatible 2-tier Artifact.

    Small files/dirs (<= 50 MiB default) are deduplicated into `.loglog/blobs/sha256/`.
    Heavy checkpoints/datasets are stored as immutable manifests (paths, sizes, hashes,
    step/token linkage) without duplicating multi-GB weights.
    """

    def __init__(
        self,
        name: str,
        type: str = "dataset",
        description: str | None = None,
        metadata: dict[str, Any] | None = None,
        incremental: bool = False,
        use_as: str | None = None,
    ) -> None:
        self.name = str(name)
        self.type = str(type)
        self.description = description or ""
        self.metadata: dict[str, Any] = dict(json_sanitize(metadata or {}))
        self.aliases: list[str] = []
        self.version: str = "v0"
        self.id: str | None = None
        self.logged_step: int | None = None
        self.created_at: float | None = None
        self._entries: dict[str, dict[str, Any]] = {}
        self._pending_files: list[tuple[str, Path]] = []
        self._pending_refs: list[tuple[str, str]] = []
        self._pending_objects: list[tuple[str, Any]] = []
        self._root_dir: Path | None = None

    @property
    def qualified_name(self) -> str:
        return f"{self.name}:{self.version}"

    @property
    def manifest(self) -> dict[str, Any]:
        return {"entries": dict(self._entries)}

    def add_file(self, local_path: str | os.PathLike[str], name: str | None = None, is_tmp: bool = False) -> dict[str, Any]:
        src = Path(local_path).expanduser().resolve()
        if not src.is_file():
            raise FileNotFoundError(f"Artifact file not found: {src}")
        logical = name or src.name
        self._pending_files.append((logical, src))
        return {"path": logical, "local_path": str(src), "size": src.stat().st_size}

    def add_dir(self, local_path: str | os.PathLike[str], name: str | None = None) -> None:
        src = Path(local_path).expanduser().resolve()
        if not src.is_dir():
            raise FileNotFoundError(f"Artifact directory not found: {src}")
        prefix = name.strip("/") if name else ""
        for root, dirnames, filenames in os.walk(src):
            dirnames[:] = sorted(d for d in dirnames if d not in (".git", "__pycache__"))
            for fn in sorted(filenames):
                fp = Path(root) / fn
                rel = fp.relative_to(src).as_posix()
                logical = f"{prefix}/{rel}" if prefix else rel
                self._pending_files.append((logical, fp))

    def add_reference(
        self,
        uri: str,
        name: str | None = None,
        checksum: bool = True,
        max_objects: int | None = None,
    ) -> dict[str, Any]:
        logical = name or uri.rstrip("/").split("/")[-1] or "reference"
        self._pending_refs.append((logical, str(uri)))
        return {"path": logical, "ref": str(uri)}

    def add(self, obj: Any, name: str) -> None:
        self._pending_objects.append((str(name), obj))

    def _commit(self, blob_store: BlobStore) -> dict[str, Any]:
        """Materialize pending files/objects into 2-tier storage (blobs or manifest refs)."""
        self._root_dir = blob_store.root_dir
        total_size = 0
        # Check aggregate size first: if a directory artifact (e.g. model checkpoint) exceeds
        # max_blob_bytes in aggregate, store all its files as tier-2 manifest entries so we
        # never copy gigabytes of sharded weights into .loglog/blobs/.
        existing_sizes: list[tuple[str, Path, int]] = []
        for logical, src in self._pending_files:
            if src.exists():
                sz = src.stat().st_size
                existing_sizes.append((logical, src, sz))
                total_size += sz

        force_manifest = total_size > blob_store.max_blob_bytes

        for logical, src, sz in existing_sizes:
            if force_manifest:
                from loglog.storage.layout import sha256_file

                digest, partial = sha256_file(src, max_full_bytes=blob_store.max_blob_bytes)
                self._entries[logical] = {
                    "storage": "manifest",
                    "sha256": digest,
                    "partial_hash": partial,
                    "size": sz,
                    "source_path": str(src),
                }
            else:
                self._entries[logical] = blob_store.put_file(src)

        for logical, uri in self._pending_refs:
            entry: dict[str, Any] = {"storage": "reference", "uri": uri, "size": 0}
            if uri.startswith("file://"):
                p = Path(uri[7:])
                if p.is_file():
                    entry["size"] = p.stat().st_size
                    entry["source_path"] = str(p)
            self._entries[logical] = entry

        for logical, obj in self._pending_objects:
            if isinstance(obj, Table):
                raw = json.dumps(obj.to_dict(), indent=2).encode("utf-8")
                digest = blob_store.put_bytes(raw)
                key = logical if logical.endswith(".json") else f"{logical}.table.json"
                self._entries[key] = {"storage": "blob", "sha256": digest, "size": len(raw)}
            elif isinstance(obj, Html):
                raw = obj.html.encode("utf-8")
                digest = blob_store.put_bytes(raw)
                key = logical if logical.endswith(".html") else f"{logical}.html"
                self._entries[key] = {"storage": "blob", "sha256": digest, "size": len(raw)}
            elif isinstance(obj, Image):
                with tempfile.TemporaryDirectory() as td:
                    saved = obj.save_to(Path(td) / "img")
                    ent = blob_store.put_file(saved)
                    key = logical if "." in Path(logical).name else f"{logical}{saved.suffix}"
                    self._entries[key] = ent
            else:
                raw = json.dumps(json_sanitize(obj), indent=2).encode("utf-8")
                digest = blob_store.put_bytes(raw)
                self._entries[logical] = {"storage": "blob", "sha256": digest, "size": len(raw)}

        self._pending_files.clear()
        self._pending_refs.clear()
        self._pending_objects.clear()
        return self.to_record()

    def to_record(self) -> dict[str, Any]:
        total_bytes = sum(int(e.get("size", 0)) for e in self._entries.values())
        tiers = sorted({str(e.get("storage", "manifest")) for e in self._entries.values()})
        return {
            "id": self.id,
            "name": self.name,
            "type": self.type,
            "version": self.version,
            "aliases": list(self.aliases),
            "description": self.description,
            "metadata": self.metadata,
            "logged_step": self.logged_step,
            "created_at": self.created_at,
            "file_count": len(self._entries),
            "total_bytes": total_bytes,
            "storage_tiers": tiers,
            "entries": self._entries,
        }

    @classmethod
    def from_record(cls, rec: dict[str, Any], root_dir: Path | None = None) -> Artifact:
        art = cls(
            name=rec["name"],
            type=rec.get("type", "dataset"),
            description=rec.get("description", ""),
            metadata=rec.get("metadata", {}),
        )
        art.id = rec.get("id")
        art.version = rec.get("version", "v0")
        art.aliases = list(rec.get("aliases", []))
        art.logged_step = rec.get("logged_step")
        art.created_at = rec.get("created_at")
        art._entries = dict(rec.get("entries", {}))
        art._root_dir = root_dir
        return art

    def save(self) -> Artifact:
        return self

    def wait(self, timeout: int | None = None) -> Artifact:
        return self

    def download(self, root: str | os.PathLike[str] | None = None) -> str:
        """Download/materialize artifact files to `root` (or a local cache dir)."""
        if self._root_dir is None:
            raise RuntimeError("Artifact has not been logged or loaded from a LogLog store.")
        store = BlobStore(self._root_dir)
        dest_root = Path(root) if root else (self._root_dir / "artifacts_cache" / f"{self.name}-{self.version}")
        dest_root.mkdir(parents=True, exist_ok=True)
        for logical, entry in self._entries.items():
            if entry.get("storage") == "reference":
                continue
            store.materialize_file(entry, dest_root / logical)
        return str(dest_root)

    def file(self, root: str | os.PathLike[str] | None = None) -> str:
        dest = Path(self.download(root=root))
        files = [p for p in dest.rglob("*") if p.is_file()]
        if len(files) != 1:
            raise ValueError(f"Expected 1 file in artifact {self.name}, found {len(files)}")
        return str(files[0])
