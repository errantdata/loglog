"""W&B-compatible Run Summary backed by `summary.json`."""

from __future__ import annotations

from collections.abc import Callable, Iterator, Mapping, MutableMapping
from typing import Any

from loglog.storage.layout import json_sanitize


class Summary(MutableMapping[str, Any]):
    """Tracks latest / defined-aggregation / pinned KPI values for a run."""

    def __init__(
        self,
        initial: Mapping[str, Any] | None = None,
        on_change: Callable[[dict[str, Any]], None] | None = None,
    ) -> None:
        object.__setattr__(self, "_data", dict(initial or {}))
        object.__setattr__(self, "_pinned", set())
        object.__setattr__(self, "_stats", {})  # metric -> {min, max, sum, count}
        object.__setattr__(self, "_on_change", on_change)

    def _notify(self) -> None:
        cb = object.__getattribute__(self, "_on_change")
        if cb is not None:
            cb(dict(object.__getattribute__(self, "_data")))

    def as_dict(self) -> dict[str, Any]:
        return dict(object.__getattribute__(self, "_data"))

    def record_scalar(self, key: str, value: float, mode: str | None = None) -> None:
        """Update summary automatically from a logged scalar unless explicitly pinned."""
        pinned = object.__getattribute__(self, "_pinned")
        if key in pinned:
            return
        if mode == "none":
            return
        data = object.__getattribute__(self, "_data")
        stats = object.__getattribute__(self, "_stats")
        st = stats.get(key)
        if st is None:
            st = {"min": value, "max": value, "sum": value, "count": 1}
            stats[key] = st
        else:
            if value < st["min"]:
                st["min"] = value
            if value > st["max"]:
                st["max"] = value
            st["sum"] += value
            st["count"] += 1

        if mode == "min":
            data[key] = st["min"]
        elif mode == "max":
            data[key] = st["max"]
        elif mode == "mean":
            data[key] = st["sum"] / st["count"]
        else:
            # Default W&B behavior: latest value
            data[key] = value
        self._notify()

    def __getitem__(self, key: str) -> Any:
        return object.__getattribute__(self, "_data")[key]

    def __setitem__(self, key: str, value: Any) -> None:
        k = str(key)
        object.__getattribute__(self, "_data")[k] = json_sanitize(value)
        object.__getattribute__(self, "_pinned").add(k)
        self._notify()

    def __delitem__(self, key: str) -> None:
        del object.__getattribute__(self, "_data")[key]
        object.__getattribute__(self, "_pinned").discard(key)
        self._notify()

    def __iter__(self) -> Iterator[str]:
        return iter(object.__getattribute__(self, "_data"))

    def __len__(self) -> int:
        return len(object.__getattribute__(self, "_data"))

    def __contains__(self, key: object) -> bool:
        return key in object.__getattribute__(self, "_data")

    def __getattr__(self, key: str) -> Any:
        if key.startswith("_"):
            raise AttributeError(key)
        data = object.__getattribute__(self, "_data")
        if key in data:
            return data[key]
        raise AttributeError(f"'Summary' object has no attribute {key!r}")

    def __setattr__(self, key: str, value: Any) -> None:
        if key.startswith("_"):
            object.__setattr__(self, key, value)
        else:
            self[key] = value

    def update(self, d: Mapping[str, Any] | None = None, **kwargs: Any) -> None:  # type: ignore[override]
        data = object.__getattribute__(self, "_data")
        pinned = object.__getattribute__(self, "_pinned")
        changed = False
        if d is not None:
            for k, v in d.items():
                sk = str(k)
                data[sk] = json_sanitize(v)
                pinned.add(sk)
                changed = True
        for k, v in kwargs.items():
            sk = str(k)
            data[sk] = json_sanitize(v)
            pinned.add(sk)
            changed = True
        if changed:
            self._notify()

    def get(self, key: str, default: Any = None) -> Any:
        return object.__getattribute__(self, "_data").get(key, default)

    def __repr__(self) -> str:
        return f"Summary({object.__getattribute__(self, '_data')!r})"
