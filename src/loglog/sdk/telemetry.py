"""Optional lightweight background system/GPU telemetry collector (pynvml + psutil)."""

from __future__ import annotations

import threading
from collections.abc import Callable


class SystemTelemetryCollector:
    """Periodically samples GPU util/mem/temp/power and CPU/RAM without blocking training."""

    def __init__(
        self,
        emit_fn: Callable[[dict[str, float]], None],
        interval_sec: float = 5.0,
    ) -> None:
        self._emit = emit_fn
        self._interval = max(0.5, float(interval_sec))
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._nvml = None
        self._nvml_handles: list[object] = []
        self._psutil = None

    def start(self) -> None:
        try:
            import psutil  # type: ignore[import-not-found]

            self._psutil = psutil
            # Prime CPU percent
            psutil.cpu_percent(interval=None)
        except Exception:
            self._psutil = None

        try:
            import pynvml  # type: ignore[import-not-found]

            pynvml.nvmlInit()
            count = pynvml.nvmlDeviceGetCount()
            self._nvml_handles = [pynvml.nvmlDeviceGetHandleByIndex(i) for i in range(count)]
            self._nvml = pynvml
        except Exception:
            self._nvml = None
            self._nvml_handles = []

        if self._psutil is None and not self._nvml_handles:
            return

        self._thread = threading.Thread(target=self._loop, name="loglog-telemetry", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=2.0)
        if self._nvml is not None:
            try:
                self._nvml.nvmlShutdown()
            except Exception:
                pass
            self._nvml = None

    def _sample(self) -> dict[str, float]:
        metrics: dict[str, float] = {}
        if self._psutil is not None:
            try:
                metrics["sys/cpu"] = float(self._psutil.cpu_percent(interval=None))
                vm = self._psutil.virtual_memory()
                metrics["sys/ram_pct"] = float(vm.percent)
            except Exception:
                pass
        if self._nvml is not None and self._nvml_handles:
            utils: list[float] = []
            mems: list[float] = []
            temps: list[float] = []
            powers: list[float] = []
            for h in self._nvml_handles:
                try:
                    u = self._nvml.nvmlDeviceGetUtilizationRates(h)
                    utils.append(float(u.gpu))
                except Exception:
                    pass
                try:
                    mi = self._nvml.nvmlDeviceGetMemoryInfo(h)
                    if mi.total > 0:
                        mems.append(100.0 * float(mi.used) / float(mi.total))
                except Exception:
                    pass
                try:
                    t = self._nvml.nvmlDeviceGetTemperature(h, self._nvml.NVML_TEMPERATURE_GPU)
                    temps.append(float(t))
                except Exception:
                    pass
                try:
                    pw = self._nvml.nvmlDeviceGetPowerUsage(h) / 1000.0
                    powers.append(float(pw))
                except Exception:
                    pass
            if utils:
                metrics["gpu/util_pct"] = sum(utils) / len(utils)
            if mems:
                metrics["gpu/mem_pct"] = sum(mems) / len(mems)
            if temps:
                metrics["gpu/temp"] = sum(temps) / len(temps)
            if powers:
                metrics["sys/power_w"] = sum(powers)
        return metrics

    def _loop(self) -> None:
        while not self._stop.wait(self._interval):
            sample = self._sample()
            if sample:
                try:
                    self._emit(sample)
                except Exception:
                    pass
