"""Pure-Python incremental TensorBoard `tfevents` (TFRecord + protobuf) reader.

Zero TensorFlow / protobuf package dependency. Tracks per-file byte offsets for fast
live tailing, safely pauses on incomplete trailing writes, merges multiple event files
per run directory chronologically, and decodes both TF1 `simple_value` and TF2 `tensor`
scalar summaries.
"""

from __future__ import annotations

import math
import re
import struct
from dataclasses import dataclass, field
from pathlib import Path

# Castagnoli CRC32C lookup table (polynomial 0x82F63B78)
_CRC32C_TABLE: list[int] = []
for _i in range(256):
    _crc = _i
    for _ in range(8):
        _crc = (_crc >> 1) ^ 0x82F63B78 if (_crc & 1) else (_crc >> 1)
    _CRC32C_TABLE.append(_crc)


def _crc32c(data: bytes) -> int:
    crc = 0xFFFFFFFF
    table = _CRC32C_TABLE
    for b in data:
        crc = table[(crc ^ b) & 0xFF] ^ (crc >> 8)
    return crc ^ 0xFFFFFFFF


def _masked_crc32c(data: bytes) -> int:
    c = _crc32c(data)
    return (((c >> 15) | ((c << 17) & 0xFFFFFFFF)) + 0xA282EAD8) & 0xFFFFFFFF


def _read_varint(buf: memoryview, pos: int, end: int) -> tuple[int, int]:
    result = 0
    shift = 0
    while pos < end:
        b = buf[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if not (b & 0x80):
            return result, pos
        shift += 7
        if shift > 64:
            raise ValueError("Malformed protobuf varint")
    raise ValueError("Truncated protobuf varint")


def _skip_field(buf: memoryview, pos: int, end: int, wire_type: int) -> int:
    if wire_type == 0:  # varint
        _, pos = _read_varint(buf, pos, end)
        return pos
    if wire_type == 1:  # 64-bit
        return pos + 8
    if wire_type == 2:  # length-delimited
        length, pos = _read_varint(buf, pos, end)
        return pos + length
    if wire_type == 5:  # 32-bit
        return pos + 4
    raise ValueError(f"Unsupported protobuf wire type {wire_type}")


def _decode_scalar_tensor(buf: memoryview) -> float | None:
    """Extract a scalar float from a TF2 `TensorProto` if it is a 0-d/1-element numeric tensor."""
    pos = 0
    end = len(buf)
    dtype = 0
    tensor_content: bytes | None = None
    float_val: float | None = None
    double_val: float | None = None
    int_val: int | None = None
    int64_val: int | None = None

    while pos < end:
        tag_byte, pos = _read_varint(buf, pos, end)
        field_num = tag_byte >> 3
        wire_type = tag_byte & 0x07
        if field_num == 1 and wire_type == 0:  # dtype
            dtype, pos = _read_varint(buf, pos, end)
        elif field_num == 4 and wire_type == 2:  # tensor_content
            length, pos = _read_varint(buf, pos, end)
            tensor_content = bytes(buf[pos : pos + length])
            pos += length
        elif field_num == 5:  # float_val (packed or unpacked)
            if wire_type == 5 and pos + 4 <= end:
                float_val = struct.unpack_from("<f", buf, pos)[0]
                pos += 4
            elif wire_type == 2:
                length, pos = _read_varint(buf, pos, end)
                if length >= 4:
                    float_val = struct.unpack_from("<f", buf, pos)[0]
                pos += length
            else:
                pos = _skip_field(buf, pos, end, wire_type)
        elif field_num == 6:  # double_val
            if wire_type == 1 and pos + 8 <= end:
                double_val = struct.unpack_from("<d", buf, pos)[0]
                pos += 8
            elif wire_type == 2:
                length, pos = _read_varint(buf, pos, end)
                if length >= 8:
                    double_val = struct.unpack_from("<d", buf, pos)[0]
                pos += length
            else:
                pos = _skip_field(buf, pos, end, wire_type)
        elif field_num == 7:  # int_val
            if wire_type == 0:
                int_val, pos = _read_varint(buf, pos, end)
            else:
                pos = _skip_field(buf, pos, end, wire_type)
        elif field_num == 10:  # int64_val
            if wire_type == 0:
                int64_val, pos = _read_varint(buf, pos, end)
            else:
                pos = _skip_field(buf, pos, end, wire_type)
        else:
            pos = _skip_field(buf, pos, end, wire_type)

    if tensor_content is not None:
        if dtype == 1 and len(tensor_content) == 4:  # DT_FLOAT
            return float(struct.unpack("<f", tensor_content)[0])
        if dtype == 2 and len(tensor_content) == 8:  # DT_DOUBLE
            return float(struct.unpack("<d", tensor_content)[0])
        if dtype == 3 and len(tensor_content) == 4:  # DT_INT32
            return float(struct.unpack("<i", tensor_content)[0])
        if dtype == 9 and len(tensor_content) == 8:  # DT_INT64
            return float(struct.unpack("<q", tensor_content)[0])
        if dtype == 19 and len(tensor_content) == 2:  # DT_HALF
            return float(struct.unpack("<e", tensor_content)[0])

    if float_val is not None:
        return float(float_val)
    if double_val is not None:
        return float(double_val)
    if int64_val is not None:
        return float(int64_val)
    if int_val is not None:
        return float(int_val)
    return None


def _decode_summary_value(buf: memoryview) -> tuple[str | None, float | None]:
    """Decode `Summary.Value` returning `(tag, scalar_float)` if scalar, else `(None, None)`."""
    pos = 0
    end = len(buf)
    tag: str | None = None
    simple_value: float | None = None
    tensor_value: float | None = None

    while pos < end:
        tag_byte, pos = _read_varint(buf, pos, end)
        field_num = tag_byte >> 3
        wire_type = tag_byte & 0x07
        if field_num == 1 and wire_type == 2:  # tag
            length, pos = _read_varint(buf, pos, end)
            tag = bytes(buf[pos : pos + length]).decode("utf-8", errors="replace")
            pos += length
        elif field_num == 2 and wire_type == 5:  # simple_value (float32)
            simple_value = struct.unpack_from("<f", buf, pos)[0]
            pos += 4
        elif field_num == 8 and wire_type == 2:  # tensor (TF2 scalar)
            length, pos = _read_varint(buf, pos, end)
            tensor_value = _decode_scalar_tensor(buf[pos : pos + length])
            pos += length
        else:
            pos = _skip_field(buf, pos, end, wire_type)

    val = simple_value if simple_value is not None else tensor_value
    if tag is None or val is None or math.isnan(val) or math.isinf(val):
        return None, None
    return tag, float(val)


def _decode_summary(buf: memoryview) -> list[tuple[str, float]]:
    pos = 0
    end = len(buf)
    out: list[tuple[str, float]] = []
    while pos < end:
        tag_byte, pos = _read_varint(buf, pos, end)
        field_num = tag_byte >> 3
        wire_type = tag_byte & 0x07
        if field_num == 1 and wire_type == 2:  # repeated Summary.Value
            length, pos = _read_varint(buf, pos, end)
            tag, val = _decode_summary_value(buf[pos : pos + length])
            if tag is not None and val is not None:
                out.append((tag, val))
            pos += length
        else:
            pos = _skip_field(buf, pos, end, wire_type)
    return out


def decode_event_scalars(payload: bytes) -> tuple[float, int, list[tuple[str, float]]]:
    """Decode an `Event` protobuf payload into `(wall_time, step, [(tag, value), ...])`."""
    buf = memoryview(payload)
    pos = 0
    end = len(buf)
    wall_time = 0.0
    step = 0
    scalars: list[tuple[str, float]] = []

    try:
        while pos < end:
            tag_byte, pos = _read_varint(buf, pos, end)
            field_num = tag_byte >> 3
            wire_type = tag_byte & 0x07
            if field_num == 1 and wire_type == 1:  # wall_time (double)
                wall_time = struct.unpack_from("<d", buf, pos)[0]
                pos += 8
            elif field_num == 2 and wire_type == 0:  # step (int64)
                raw_step, pos = _read_varint(buf, pos, end)
                # Signed 64-bit two's complement
                step = raw_step - (1 << 64) if raw_step >= (1 << 63) else raw_step
            elif field_num == 5 and wire_type == 2:  # summary
                length, pos = _read_varint(buf, pos, end)
                scalars.extend(_decode_summary(buf[pos : pos + length]))
                pos += length
            else:
                pos = _skip_field(buf, pos, end, wire_type)
    except (ValueError, struct.error, IndexError):
        return wall_time, step, scalars

    return wall_time, step, scalars


def read_tfevents_records(
    path: Path,
    offset: int = 0,
    verify_length_crc: bool = True,
) -> tuple[list[tuple[float, int, list[tuple[str, float]]]], int]:
    """Read complete TFRecord Event entries starting from `offset`.

    Returns `(decoded_events, new_offset)`. Stops cleanly before any truncated
    trailing record so live-tailed files are always read safely.
    """
    if not path.exists():
        return [], offset
    size = path.stat().st_size
    if size <= offset:
        return [], offset

    events: list[tuple[float, int, list[tuple[str, float]]]] = []
    pos = offset
    with open(path, "rb") as f:
        f.seek(offset)
        while pos + 12 <= size:
            header = f.read(12)
            if len(header) < 12:
                break
            length, len_crc = struct.unpack("<QI", header)
            if verify_length_crc and _masked_crc32c(header[:8]) != len_crc:
                # Corrupted or mid-write length header; pause here
                break
            # Sanity bound: skip absurd corrupt frame lengths (>256 MiB)
            if length > 256 * 1024 * 1024:
                break
            record_end = pos + 12 + length + 4
            if record_end > size:
                # Trailing record not fully flushed to disk yet; pause and retry later
                break
            payload = f.read(length)
            footer = f.read(4)
            if len(payload) < length or len(footer) < 4:
                break
            pos = record_end
            wt, st, sc = decode_event_scalars(payload)
            if sc:
                events.append((wt, st, sc))

    return events, pos


_TFEVENTS_TS_RE = re.compile(r"tfevents\.(\d+)")


def is_tfevents_file(path: Path) -> bool:
    return "tfevents" in path.name and path.is_file()


def _tfevents_sort_key(path: Path) -> tuple[int, float, str]:
    m = _TFEVENTS_TS_RE.search(path.name)
    ts = int(m.group(1)) if m else 0
    try:
        mtime = path.stat().st_mtime
    except OSError:
        mtime = 0.0
    return (ts, mtime, path.name)


@dataclass
class _FileState:
    offset: int = 0
    inode: int | None = None


@dataclass
class TFEventsRunCache:
    """Incremental multi-file cache for a single TensorBoard run directory."""

    run_dir: Path
    file_states: dict[Path, _FileState] = field(default_factory=dict)
    # tag -> {step -> (wall_time, value)} so multiple restarted files merge cleanly by step
    _tag_step_map: dict[str, dict[int, tuple[float, float]]] = field(default_factory=dict)
    # Materialized sorted series: tag -> [(step, wall_time, value), ...]
    series: dict[str, list[tuple[int, float, float]]] = field(default_factory=dict)
    max_step: int = 0
    first_wall_time: float | None = None
    last_wall_time: float | None = None

    def discover_files(self) -> list[Path]:
        if not self.run_dir.is_dir():
            return []
        files = [p for p in self.run_dir.iterdir() if is_tfevents_file(p)]
        files.sort(key=_tfevents_sort_key)
        return files

    def refresh(self) -> int:
        """Incrementally read any newly appended events across all tfevents files in `run_dir`."""
        files = self.discover_files()
        dirty_tags: set[str] = set()
        added = 0

        for fp in files:
            try:
                st = fp.stat()
            except OSError:
                continue
            fs = self.file_states.get(fp)
            if fs is None:
                fs = _FileState(offset=0, inode=st.st_ino)
                self.file_states[fp] = fs
            elif fs.inode != st.st_ino or st.st_size < fs.offset:
                fs.offset = 0
                fs.inode = st.st_ino

            if st.st_size == fs.offset:
                continue

            events, new_off = read_tfevents_records(fp, offset=fs.offset)
            fs.offset = new_off
            for wt, step, scalars in events:
                if wt > 0:
                    if self.first_wall_time is None or wt < self.first_wall_time:
                        self.first_wall_time = wt
                    if self.last_wall_time is None or wt > self.last_wall_time:
                        self.last_wall_time = wt
                if step > self.max_step:
                    self.max_step = step
                for tag, val in scalars:
                    bucket = self._tag_step_map.setdefault(tag, {})
                    prev = bucket.get(step)
                    # Keep newer wall_time when duplicate steps exist across restarted files
                    if prev is None or wt >= prev[0]:
                        bucket[step] = (wt, val)
                        dirty_tags.add(tag)
                        added += 1

        for tag in dirty_tags:
            bucket = self._tag_step_map[tag]
            self.series[tag] = [(st, wt, val) for st, (wt, val) in sorted(bucket.items())]

        return added

    def latest_values(self) -> dict[str, float]:
        out: dict[str, float] = {}
        for tag, pts in self.series.items():
            if pts:
                out[tag] = pts[-1][2]
        return out


def encode_tfrecord(payload: bytes) -> bytes:
    """Helper to write valid TFRecord frames (useful for tests & synthetic fixtures)."""
    header_len = struct.pack("<Q", len(payload))
    header = header_len + struct.pack("<I", _masked_crc32c(header_len))
    footer = struct.pack("<I", _masked_crc32c(payload))
    return header + payload + footer


def encode_scalar_event(step: int, wall_time: float, scalars: dict[str, float]) -> bytes:
    """Minimal protobuf encoder for `Event(wall_time, step, summary)` (used in tests)."""

    def _varint(n: int) -> bytes:
        if n < 0:
            n += 1 << 64
        out = bytearray()
        while True:
            b = n & 0x7F
            n >>= 7
            if n:
                out.append(b | 0x80)
            else:
                out.append(b)
                return bytes(out)

    def _bytes_field(field_num: int, data: bytes) -> bytes:
        return _varint((field_num << 3) | 2) + _varint(len(data)) + data

    summary_bytes = bytearray()
    for tag, val in scalars.items():
        val_msg = _bytes_field(1, tag.encode("utf-8")) + _varint((2 << 3) | 5) + struct.pack("<f", float(val))
        summary_bytes.extend(_bytes_field(1, val_msg))

    event = bytearray()
    event.extend(_varint((1 << 3) | 1))
    event.extend(struct.pack("<d", float(wall_time)))
    event.extend(_varint((2 << 3) | 0))
    event.extend(_varint(int(step)))
    event.extend(_bytes_field(5, bytes(summary_bytes)))
    return encode_tfrecord(bytes(event))
