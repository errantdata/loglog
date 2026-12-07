"""LogLog: local-first, zero-API-key Weights & Biases drop-in & TensorBoard alternative."""

from __future__ import annotations

import os
import sys
import types
import warnings
from collections.abc import Mapping, Sequence
from typing import Any

from loglog.sdk.api import Api, ApiRun
from loglog.sdk.config import Config
from loglog.sdk.run import DisabledRun, Run
from loglog.sdk.summary import Summary
from loglog.sdk.types import AlertLevel, Artifact, CustomChart, Histogram, Html, Image, Settings, Table, plot

__version__ = "0.2.3"

# Active run (literally None when inactive so `if wandb.run is not None:` works identically to W&B)
run: Run | DisabledRun | None = None

_WARNED_NOOPS: set[str] = set()


class _RunProxy:
    """Module-level proxy for `loglog.config` and `loglog.summary`."""

    def __init__(self, attr: str) -> None:
        self._attr = attr
        self._fallback = Config() if attr == "config" else Summary()

    def _target(self) -> Any:
        if run is not None:
            return getattr(run, self._attr)
        return self._fallback

    def __getattr__(self, item: str) -> Any:
        return getattr(self._target(), item)

    def __getitem__(self, key: str) -> Any:
        return self._target()[key]

    def __setitem__(self, key: str, value: Any) -> None:
        self._target()[key] = value

    def __contains__(self, key: object) -> bool:
        return key in self._target()

    def __iter__(self):
        return iter(self._target())

    def __len__(self) -> int:
        return len(self._target())

    def __repr__(self) -> str:
        return repr(self._target())


config: Any = _RunProxy("config")
summary: Any = _RunProxy("summary")


class _EnvNamespace:
    """W&B `wandb.env` compatibility namespace (used by HF Transformers / Accelerate)."""

    PROJECT = "WANDB_PROJECT"
    ENTITY = "WANDB_ENTITY"
    MODE = "WANDB_MODE"
    DIR = "WANDB_DIR"
    NAME = "WANDB_NAME"
    RUN_GROUP = "WANDB_RUN_GROUP"
    RUN_ID = "WANDB_RUN_ID"
    NOTES = "WANDB_NOTES"
    TAGS = "WANDB_TAGS"
    DISABLED = "WANDB_DISABLED"

    @staticmethod
    def set_entity(value: str, env: dict[str, str] | None = None) -> None:
        (os.environ if env is None else env)["WANDB_ENTITY"] = str(value)

    @staticmethod
    def set_project(value: str, env: dict[str, str] | None = None) -> None:
        (os.environ if env is None else env)["WANDB_PROJECT"] = str(value)

    @staticmethod
    def get_project(default: str | None = None, env: Mapping[str, str] | None = None) -> str | None:
        e = os.environ if env is None else env
        return e.get("LOGLOG_PROJECT") or e.get("WANDB_PROJECT") or default

    @staticmethod
    def get_entity(default: str | None = None, env: Mapping[str, str] | None = None) -> str | None:
        e = os.environ if env is None else env
        return e.get("LOGLOG_ENTITY") or e.get("WANDB_ENTITY") or default

    @staticmethod
    def is_debug(default: str | None = None, env: Mapping[str, str] | None = None) -> bool:
        return False


env = _EnvNamespace()


def termwarn(msg: str, repeat: bool = True) -> None:
    if not repeat and msg in _WARNED_NOOPS:
        return
    _WARNED_NOOPS.add(msg)
    warnings.warn(f"[loglog] {msg}", RuntimeWarning, stacklevel=2)


def termlog(msg: str = "", newline: bool = True, repeat: bool = True) -> None:
    if not repeat and msg in _WARNED_NOOPS:
        return
    _WARNED_NOOPS.add(msg)
    sys.stderr.write(f"[loglog] {msg}" + ("\n" if newline else ""))


def termerror(msg: str, repeat: bool = True) -> None:
    sys.stderr.write(f"[loglog] ERROR: {msg}\n")


def _warn_noop(name: str) -> None:
    if name not in _WARNED_NOOPS:
        _WARNED_NOOPS.add(name)
        warnings.warn(
            f"[loglog] `{name}()` is a cloud-only W&B API and is a no-op in LogLog.",
            RuntimeWarning,
            stacklevel=3,
        )


def login(
    anonymous: str | None = None,
    key: str | None = None,
    relogin: bool | None = None,
    host: str | None = None,
    force: bool | None = None,
    timeout: int | None = None,
    verify: bool = False,
) -> bool:
    """Silent no-op returning True — LogLog is local-first and requires no API keys."""
    return True


def _resolve_mode(explicit_mode: str | None) -> str:
    if explicit_mode is not None:
        return str(explicit_mode).strip().lower()
    if os.environ.get("WANDB_DISABLED", "").strip().lower() in ("1", "true", "yes"):
        return "disabled"
    env_mode = os.environ.get("LOGLOG_MODE") or os.environ.get("WANDB_MODE")
    if env_mode:
        return env_mode.strip().lower()
    return "local"


def _clear_active_run(finished_run: Run | DisabledRun) -> None:
    global run
    if run is finished_run:
        run = None


def init(
    job_type: str | None = None,
    dir: str | os.PathLike[str] | None = None,
    config: Any = None,
    project: str | None = None,
    entity: str | None = None,
    reinit: bool | str | None = None,
    tags: Sequence[str] | None = None,
    group: str | None = None,
    name: str | None = None,
    notes: str | None = None,
    magic: bool | dict[str, Any] | None = None,
    config_exclude_keys: Sequence[str] | None = None,
    config_include_keys: Sequence[str] | None = None,
    anonymous: str | None = None,
    mode: str | None = None,
    allow_val_change: bool | None = None,
    resume: bool | str | None = None,
    force: bool | None = None,
    tensorboard: bool | None = None,
    sync_tensorboard: bool | None = None,
    monitor_gym: bool | None = None,
    save_code: bool | None = True,
    id: str | None = None,
    fork_from: str | None = None,
    resume_from: str | None = None,
    settings: Settings | dict[str, Any] | None = None,
    telemetry: bool | float | None = None,
    **kwargs: Any,
) -> Run | DisabledRun:
    """Initialize a local LogLog run (drop-in replacement for `wandb.init`)."""
    global run
    if run is not None and reinit:
        run.finish()

    resolved_mode = _resolve_mode(mode)
    if resolved_mode == "disabled":
        new_run: Run | DisabledRun = DisabledRun(
            project=project,
            name=name,
            id=id,
            group=group,
            job_type=job_type,
            tags=tags,
            notes=notes,
            config=config,
            dir=dir,
            entity=entity,
        )
        run = new_run
        return new_run

    # Handle config_include_keys / config_exclude_keys if supplied
    cfg = config
    if cfg is not None and (config_include_keys or config_exclude_keys):
        from loglog.sdk.config import coerce_config_mapping

        d = coerce_config_mapping(cfg)
        if config_include_keys:
            inc = set(config_include_keys)
            d = {k: v for k, v in d.items() if k in inc}
        if config_exclude_keys:
            exc = set(config_exclude_keys)
            d = {k: v for k, v in d.items() if k not in exc}
        cfg = d

    env_tags = os.environ.get("LOGLOG_TAGS") or os.environ.get("WANDB_TAGS")
    resolved_tags = list(tags) if tags is not None else ([t.strip() for t in env_tags.split(",") if t.strip()] if env_tags else [])

    new_run = Run(
        project=project,
        name=name,
        id=id,
        group=group,
        job_type=job_type,
        tags=resolved_tags,
        notes=notes,
        config=cfg,
        dir=dir,
        entity=entity,
        mode=resolved_mode,
        resume=resume,
        save_code=save_code,
        sync_tensorboard=bool(sync_tensorboard or tensorboard),
        telemetry=telemetry,
        on_finish=_clear_active_run,
    )
    run = new_run
    return new_run


def finish(exit_code: int | None = 0, quiet: bool | None = None) -> None:
    global run
    if run is not None:
        r = run
        run = None
        r.finish(exit_code=exit_code, quiet=quiet)


def log(
    data: Mapping[str, Any],
    step: int | None = None,
    commit: bool | None = None,
    sync: bool | None = None,
) -> None:
    if run is None:
        raise RuntimeError("You must call loglog.init() before loglog.log()")
    run.log(data, step=step, commit=commit, sync=sync)


def define_metric(
    name: str,
    step_metric: str | None = None,
    step_sync: bool | None = None,
    hidden: bool | None = None,
    summary: str | None = None,
    goal: str | None = None,
    overwrite: bool | None = None,
) -> dict[str, Any]:
    if run is None:
        return {"name": name, "step_metric": step_metric, "summary": summary}
    return run.define_metric(
        name=name,
        step_metric=step_metric,
        step_sync=step_sync,
        hidden=hidden,
        summary=summary,
        goal=goal,
        overwrite=overwrite,
    )


def log_artifact(
    artifact_or_path: Artifact | str | os.PathLike[str],
    name: str | None = None,
    type: str | None = None,
    aliases: Sequence[str] | None = None,
    tags: Sequence[str] | None = None,
) -> Artifact:
    if run is None:
        raise RuntimeError("You must call loglog.init() before loglog.log_artifact()")
    return run.log_artifact(artifact_or_path, name=name, type=type, aliases=aliases, tags=tags)


def use_artifact(
    artifact_or_name: Artifact | str,
    type: str | None = None,
    aliases: Sequence[str] | None = None,
    use_as: str | None = None,
) -> Artifact:
    if run is None:
        raise RuntimeError("You must call loglog.init() before loglog.use_artifact()")
    return run.use_artifact(artifact_or_name, type=type, aliases=aliases, use_as=use_as)


def save(
    glob_str: str | os.PathLike[str] | None = None,
    base_path: str | os.PathLike[str] | None = None,
    policy: str = "live",
) -> list[str]:
    if run is None:
        return []
    return run.save(glob_str=glob_str, base_path=base_path, policy=policy)


def alert(
    title: str,
    text: str,
    level: AlertLevel | str | None = None,
    wait_duration: int = 300,
) -> None:
    if run is None:
        return
    run.alert(title=title, text=text, level=level, wait_duration=wait_duration)


def watch(
    models: Any,
    criterion: Any = None,
    log: str | None = "gradients",
    log_freq: int = 1000,
    idx: int | None = None,
    log_graph: bool = False,
    log_freq_override: bool = False,
) -> None:
    if run is not None:
        run.watch(
            models,
            criterion=criterion,
            log=log,
            log_freq=log_freq,
            idx=idx,
            log_graph=log_graph,
            log_freq_override=log_freq_override,
        )


def unwatch(models: Any = None) -> None:
    if run is not None:
        run.unwatch(models)


def mark_preempting() -> None:
    if run is not None:
        run.mark_preempting()


# Graceful cloud-only no-ops
def sweep(*args: Any, **kwargs: Any) -> str:
    _warn_noop("sweep")
    return "local-sweep-noop"


def agent(*args: Any, **kwargs: Any) -> None:
    _warn_noop("agent")


def controller(*args: Any, **kwargs: Any) -> None:
    _warn_noop("controller")


def require(*args: Any, **kwargs: Any) -> None:
    _warn_noop("require")


def teardown(exit_code: int | None = None) -> None:
    _warn_noop("teardown")
    if run is not None:
        finish(exit_code=exit_code)


def join(exit_code: int | None = None) -> None:
    finish(exit_code=exit_code)


def setup(settings: Any = None) -> None:
    return


class _ConfigUtilShim:
    @staticmethod
    def dict_from_config_file(path: str) -> dict[str, Any]:
        from pathlib import Path

        from loglog.storage.layout import read_json_safe

        return read_json_safe(Path(path), {}) or {}


def shim_wandb(set_dummy_api_key: bool = True) -> None:
    """Register LogLog as `sys.modules['wandb']` so unmodified W&B/HF/Lightning scripts log to LogLog.

    When `set_dummy_api_key=True` and `WANDB_API_KEY` is unset, sets a local placeholder
    so scripts that gate on `if os.getenv('WANDB_API_KEY'):` run cleanly without a real key.
    """
    mod = sys.modules[__name__]
    sys.modules["wandb"] = mod

    # Register commonly imported wandb submodules used by HF Transformers, Accelerate, Lightning
    submodules: dict[str, dict[str, Any]] = {
        "wandb.env": {k: getattr(env, k) for k in dir(env) if not k.startswith("_")},
        "wandb.plot": {k: getattr(plot, k) for k in dir(plot) if not k.startswith("_")},
        "wandb.errors": {"Error": RuntimeError, "CommError": RuntimeError, "UsageError": ValueError},
        "wandb.sdk": {"wandb_run": types.SimpleNamespace(Run=Run)},
        "wandb.sdk.lib": {"config_util": _ConfigUtilShim},
        "wandb.sdk.lib.config_util": {"dict_from_config_file": _ConfigUtilShim.dict_from_config_file},
        "wandb.apis": {"public": types.SimpleNamespace(Api=Api, Run=ApiRun)},
        "wandb.apis.public": {"Api": Api, "Run": ApiRun},
    }
    for mod_name, attrs in submodules.items():
        m = types.ModuleType(mod_name)
        for k, v in attrs.items():
            setattr(m, k, v)
        sys.modules[mod_name] = m

    if set_dummy_api_key and not os.environ.get("WANDB_API_KEY"):
        os.environ["WANDB_API_KEY"] = "loglog-local"


__all__ = [
    "__version__",
    "AlertLevel",
    "Api",
    "ApiRun",
    "Artifact",
    "Config",
    "CustomChart",
    "DisabledRun",
    "Histogram",
    "Html",
    "Image",
    "Run",
    "Settings",
    "Summary",
    "Table",
    "agent",
    "alert",
    "config",
    "controller",
    "define_metric",
    "env",
    "finish",
    "init",
    "join",
    "log",
    "log_artifact",
    "login",
    "mark_preempting",
    "plot",
    "require",
    "run",
    "save",
    "setup",
    "shim_wandb",
    "summary",
    "sweep",
    "teardown",
    "termerror",
    "termlog",
    "termwarn",
    "unwatch",
    "use_artifact",
    "watch",
]
