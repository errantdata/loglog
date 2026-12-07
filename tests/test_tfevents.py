"""Tests for pure-Python incremental `tfevents` reader (synthetic + real scale1b fixture)."""

from __future__ import annotations

import struct
from pathlib import Path

import pytest

from loglog.storage.tfevents import (
    TFEventsRunCache,
    decode_event_scalars,
    encode_scalar_event,
    encode_tfrecord,
)


def test_incremental_tailing_and_partial_record_safety(tmp_path: Path) -> None:
    ev_path = tmp_path / "events.out.tfevents.1700000001.host.1.0"
    rec1 = encode_scalar_event(step=10, wall_time=1000.0, scalars={"eval/loss": 3.5, "eval/acc": 0.31})
    rec2 = encode_scalar_event(step=20, wall_time=1010.0, scalars={"eval/loss": 3.1, "eval/acc": 0.38})

    # Write rec1 + half of rec2 (simulating writer mid-flush)
    split = len(rec2) // 2
    ev_path.write_bytes(rec1 + rec2[:split])

    cache = TFEventsRunCache(tmp_path)
    added1 = cache.refresh()
    assert added1 == 2
    assert cache.series["eval/loss"] == [(10, 1000.0, pytest.approx(3.5, rel=1e-5))]
    assert cache.file_states[ev_path].offset == len(rec1)

    # Now finish writing the remainder of rec2
    with open(ev_path, "ab") as f:
        f.write(rec2[split:])

    added2 = cache.refresh()
    assert added2 == 2
    assert len(cache.series["eval/loss"]) == 2
    assert cache.series["eval/loss"][1][0] == 20
    assert cache.series["eval/loss"][1][2] == pytest.approx(3.1, rel=1e-5)
    assert cache.file_states[ev_path].offset == len(rec1) + len(rec2)

    # Third refresh with no new bytes is a 0-op
    assert cache.refresh() == 0


def test_multi_file_merge_and_dedupe(tmp_path: Path) -> None:
    f1 = tmp_path / "events.out.tfevents.1700000001.host.1.0"
    f2 = tmp_path / "events.out.tfevents.1700000500.host.2.0"

    f1.write_bytes(
        encode_scalar_event(step=10, wall_time=1000.0, scalars={"eval/loss": 3.5})
        + encode_scalar_event(step=20, wall_time=1010.0, scalars={"eval/loss": 3.2})
    )
    # Restarted writer overlaps step 20 with newer wall_time and adds step 30
    f2.write_bytes(
        encode_scalar_event(step=20, wall_time=1500.0, scalars={"eval/loss": 3.15})
        + encode_scalar_event(step=30, wall_time=1520.0, scalars={"eval/loss": 2.9})
    )

    cache = TFEventsRunCache(tmp_path)
    cache.refresh()
    pts = cache.series["eval/loss"]
    assert [p[0] for p in pts] == [10, 20, 30]
    assert pts[1][2] == pytest.approx(3.15, rel=1e-5)


def test_tf2_tensor_scalar_summary_decode() -> None:
    """Verify TF2 TensorProto scalar summaries (`Summary.Value.tensor`, field 8) decode cleanly."""

    def _varint(n: int) -> bytes:
        out = bytearray()
        while True:
            b = n & 0x7F
            n >>= 7
            out.append(b | 0x80 if n else b)
            if not n:
                return bytes(out)

    def _bytes_field(fn: int, data: bytes) -> bytes:
        return _varint((fn << 3) | 2) + _varint(len(data)) + data

    # TensorProto(dtype=DT_FLOAT(1), tensor_content=<f 2.75>)
    tensor_proto = _varint((1 << 3) | 0) + _varint(1) + _bytes_field(4, struct.pack("<f", 2.75))
    val_msg = _bytes_field(1, b"tf2/loss") + _bytes_field(8, tensor_proto)
    summary_msg = _bytes_field(1, val_msg)
    event_msg = (
        _varint((1 << 3) | 1)
        + struct.pack("<d", 2000.0)
        + _varint((2 << 3) | 0)
        + _varint(42)
        + _bytes_field(5, summary_msg)
    )
    wt, step, scalars = decode_event_scalars(event_msg)
    assert wt == pytest.approx(2000.0)
    assert step == 42
    assert scalars == [("tf2/loss", pytest.approx(2.75))]

    # Also round-trip via TFRecord frame
    framed = encode_tfrecord(event_msg)
    assert len(framed) == len(event_msg) + 16


SCALE1B_DIR = Path("/home/seanc/git/foundations/tb_logs/scale1b")


@pytest.mark.skipif(not SCALE1B_DIR.is_dir(), reason="Live scale1b tfevents fixture not present")
def test_live_scale1b_tfevents_ingestion() -> None:
    for run_name in ("MoM_PAR_L16", "Dn_KV", "MoM_Published"):
        cache = TFEventsRunCache(SCALE1B_DIR / run_name)
        added = cache.refresh()
        assert added > 100
        assert "eval/loss" in cache.series
        assert "eval/accuracy" in cache.series
        assert "train/step_loss" in cache.series
        assert ("cumulative_tokens" in cache.series or "progress/tokens_billions" in cache.series)
        # Steps must be strictly sorted ascending
        steps = [p[0] for p in cache.series["eval/loss"]]
        assert steps == sorted(steps)
        assert len(steps) == len(set(steps))
