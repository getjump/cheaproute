"""
State files shared with the OpenCode and omp processes, a port of src/state.js.

The catalog snapshot and the status rows are shared by every harness; pins
and the decision log are per harness. Writers merge by timestamp before an
atomic replace, so concurrent processes never erase each other's rows.
"""

from __future__ import annotations

import json
import os
import random
import string
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

STATUS_TTL_MS = 24 * 60 * 60_000
STATUS_LIMIT = 100
PIN_LIMIT = 500
SNAPSHOT_LIMIT = 12
LOG_LIMIT_BYTES = 1_048_576

PINS_FILE = "hermes-pins.json"
LOG_FILE = "hermes-router.log"


def now_ms() -> int:
    return int(time.time() * 1000)


def read_json(file: Path, fallback: Any) -> Any:
    try:
        parsed = json.loads(Path(file).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return fallback
    return parsed if isinstance(parsed, dict) else fallback


def write_json(file: Path, value: Any) -> None:
    """Atomic replace: a unique temp file next to the target, then rename."""
    path = Path(file)
    path.parent.mkdir(parents=True, exist_ok=True)
    suffix = "".join(random.choices(string.ascii_lowercase + string.digits, k=6))
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{now_ms():x}.{suffix}.tmp")
    try:
        tmp.write_text(json.dumps(value, separators=(",", ":")), encoding="utf-8")
        os.replace(tmp, path)
    except BaseException:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise


def _stamp(value: Any, field: str) -> float:
    stamp = value.get(field) if isinstance(value, dict) else None
    return stamp if isinstance(stamp, (int, float)) and not isinstance(stamp, bool) else 0


def merge_newer(disk: dict, memory: dict, field: str) -> dict:
    """Newest timestamp wins; equal timestamps keep the in-memory row."""
    merged = dict(disk)
    for key, value in (memory or {}).items():
        current = merged.get(key)
        if not current or _stamp(value, field) >= _stamp(current, field):
            merged[key] = value
    return merged


def _newest(entries: list, field: str, limit: int) -> dict:
    ordered = sorted(entries, key=lambda item: _stamp(item[1], field), reverse=True)
    return dict(ordered[:limit])


def read_status(directory: Path) -> dict:
    parsed = read_json(Path(directory) / "status.json", {})
    sessions = parsed.get("sessions")
    return sessions if isinstance(sessions, dict) else {}


def save_status(directory: Path, sessions: dict, now: float) -> dict:
    merged = merge_newer(read_status(directory), sessions, "updatedAt")
    fresh = [
        (key, entry)
        for key, entry in merged.items()
        if entry and now - _stamp(entry, "updatedAt") <= STATUS_TTL_MS
    ]
    kept = _newest(fresh, "updatedAt", STATUS_LIMIT)
    write_json(Path(directory) / "status.json", {"version": 1, "sessions": kept})
    return kept


def read_pins(directory: Path) -> dict:
    parsed = read_json(Path(directory) / PINS_FILE, {})
    pins = parsed.get("pins")
    return pins if isinstance(pins, dict) else {}


def save_pins(directory: Path, pins: dict, now: float, idle_ms: float) -> dict:
    """Merge with the file, drop pins idle longer than idle_ms, keep the newest."""
    merged = merge_newer(read_pins(directory), pins, "lastSeenAt")
    fresh = [
        (key, pin)
        for key, pin in merged.items()
        if isinstance(pin, dict)
        and isinstance(pin.get("lastSeenAt"), (int, float))
        and idle_ms > 0
        and now - pin["lastSeenAt"] <= idle_ms
    ]
    recent = _newest(fresh, "lastSeenAt", PIN_LIMIT)
    write_json(Path(directory) / PINS_FILE, {"version": 1, "pins": recent})
    return recent


def read_snapshot(directory: Path) -> dict:
    parsed = read_json(Path(directory) / "snapshot.json", {})
    models = parsed.get("models")
    return models if isinstance(models, dict) else {}


def save_snapshot_model(directory: Path, model: str, entry: dict, limit: Any = SNAPSHOT_LIMIT) -> dict:
    """Store one model's catalog, keeping other processes' newer entries."""
    models = dict(read_snapshot(directory))
    current = models.get(model)
    if not current or _stamp(current, "fetchedAt") <= _stamp(entry, "fetchedAt"):
        models[model] = entry
    try:
        cap = max(1, int(limit))
    except (TypeError, ValueError):
        cap = SNAPSHOT_LIMIT
    kept = _newest(list(models.items()), "fetchedAt", cap)
    write_json(Path(directory) / "snapshot.json", {"version": 1, "models": kept})
    return kept


def _iso_now() -> str:
    moment = datetime.now(timezone.utc)
    return moment.strftime("%Y-%m-%dT%H:%M:%S.") + f"{moment.microsecond // 1000:03d}Z"


def log_line(directory: Path, line: str) -> None:
    """Append to the decision log; logging never breaks a request."""
    try:
        path = Path(directory)
        path.mkdir(parents=True, exist_ok=True)
        file = path / LOG_FILE
        try:
            if file.stat().st_size > LOG_LIMIT_BYTES:
                os.replace(file, path / f"{LOG_FILE}.1")
        except OSError:
            pass
        with open(file, "a", encoding="utf-8") as handle:
            handle.write(f"{_iso_now()} {line}\n")
    except Exception:
        pass
