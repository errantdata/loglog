"""W&B-compatible Config object supporting dict and attribute access."""

from __future__ import annotations

import dataclasses
from collections.abc import Callable, Iterator, Mapping, MutableMapping
from typing import Any

from loglog.storage.layout import json_sanitize


def coerce_config_mapping(obj: Any) -> dict[str, Any]:
    """Convert dict, argparse.Namespace, dataclass, or OmegaConf into a plain dict."""
    if obj is None:
        return {}
    if isinstance(obj, Config):
        return obj.as_dict()
    if isinstance(obj, Mapping):
        return {str(k): json_sanitize(v) for k, v in obj.items()}
    if dataclasses.is_dataclass(obj) and not isinstance(obj, type):
        return {f.name: json_sanitize(getattr(obj, f.name)) for f in dataclasses.fields(obj)}
    # OmegaConf DictConfig support without requiring omegaconf
    mod = type(obj).__module__
    if mod.startswith("omegaconf"):
        try:
            from omegaconf import OmegaConf

            container = OmegaConf.to_container(obj, resolve=True)
            if isinstance(container, Mapping):
                return {str(k): json_sanitize(v) for k, v in container.items()}
        except Exception:
            pass
    if hasattr(obj, "__dict__") and not isinstance(obj, type):
        return {
            str(k): json_sanitize(v)
            for k, v in vars(obj).items()
            if not str(k).startswith("_")
        }
    raise TypeError(f"Unsupported config object of type {type(obj).__name__}")


class Config(MutableMapping[str, Any]):
    """Hyperparameter store with both dict (`config['lr']`) and attribute (`config.lr`) access."""

    def __init__(
        self,
        initial: Any = None,
        on_change: Callable[[dict[str, Any]], None] | None = None,
    ) -> None:
        object.__setattr__(self, "_data", {})
        object.__setattr__(self, "_on_change", on_change)
        if initial is not None:
            self.update(initial, allow_val_change=True)

    def _notify(self) -> None:
        cb = object.__getattribute__(self, "_on_change")
        if cb is not None:
            cb(dict(object.__getattribute__(self, "_data")))

    def as_dict(self) -> dict[str, Any]:
        return dict(object.__getattribute__(self, "_data"))

    def __getitem__(self, key: str) -> Any:
        return object.__getattribute__(self, "_data")[key]

    def __setitem__(self, key: str, value: Any) -> None:
        object.__getattribute__(self, "_data")[str(key)] = json_sanitize(value)
        self._notify()

    def __delitem__(self, key: str) -> None:
        del object.__getattribute__(self, "_data")[key]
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
        raise AttributeError(f"'Config' object has no attribute {key!r}")

    def __setattr__(self, key: str, value: Any) -> None:
        if key.startswith("_"):
            object.__setattr__(self, key, value)
        else:
            self[key] = value

    def __delattr__(self, key: str) -> None:
        if key.startswith("_"):
            object.__delattr__(self, key)
        else:
            del self[key]

    def update(self, d: Any = None, allow_val_change: bool | None = None, **kwargs: Any) -> None:  # type: ignore[override]
        incoming: dict[str, Any] = {}
        if d is not None:
            incoming.update(coerce_config_mapping(d))
        if kwargs:
            incoming.update({str(k): json_sanitize(v) for k, v in kwargs.items()})
        if not incoming:
            return

        data = object.__getattribute__(self, "_data")
        for k, v in incoming.items():
            if allow_val_change is False and k in data and data[k] != v:
                raise ValueError(
                    f"Config key {k!r} already set to {data[k]!r}; pass allow_val_change=True to overwrite."
                )
            data[k] = v
        self._notify()

    def setdefaults(self, d: Any) -> None:
        incoming = coerce_config_mapping(d)
        data = object.__getattribute__(self, "_data")
        changed = False
        for k, v in incoming.items():
            if k not in data:
                data[k] = v
                changed = True
        if changed:
            self._notify()

    def get(self, key: str, default: Any = None) -> Any:
        return object.__getattribute__(self, "_data").get(key, default)

    def keys(self):  # type: ignore[override]
        return object.__getattribute__(self, "_data").keys()

    def values(self):  # type: ignore[override]
        return object.__getattribute__(self, "_data").values()

    def items(self):  # type: ignore[override]
        return object.__getattribute__(self, "_data").items()

    def __repr__(self) -> str:
        return f"Config({object.__getattribute__(self, '_data')!r})"
