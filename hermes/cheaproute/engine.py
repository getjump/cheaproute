"""
The routing engine for Hermes, a port of src/engine.js.

Hermes calls request middleware synchronously from several agent threads, so
this engine is synchronous and guards its maps with one lock; catalog fetches
run outside the lock. It never raises into a request path: a catalog, ranking
or state failure returns None and the request goes out unchanged.
"""

from __future__ import annotations

import json
import threading
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable

from . import nanogpt
from .config import request_for, state_dir, usage_for
from .router import (
    PER_MILLION,
    build_provider,
    choose_order,
    effective_policy,
    filter_rows,
    ineligible_reason,
    is_model_id,
    is_object,
    js_string,
    pin_fresh,
    rank_endpoints,
)
from .state import (
    log_line,
    now_ms,
    read_pins,
    read_snapshot,
    save_pins,
    save_snapshot_model,
    save_status,
)

CATALOG_URL = "https://openrouter.ai/api/v1/models"
FETCH_TIMEOUT_S = 10
PIN_PERSIST_MS = 60_000
STATUS_PERSIST_MS = 60_000
FAILURE_BACKOFF_MS = 2 * 60_000
HARD_STALE_PERIODS = 2
DEFAULT_REFRESH_MINUTES = 30
USER_AGENT = "cheaproute-hermes"

ENDPOINT_FIELDS = [
    "provider_name",
    "tag",
    "quantization",
    "status",
    "service_tier",
    "pricing",
    "supports_implicit_caching",
    "supported_parameters",
    "supports_tool_choice",
    "uptime_last_5m",
    "uptime_last_30m",
]


def endpoint_url(model: str) -> str:
    slug = "/".join(urllib.parse.quote(part, safe="!*'()") for part in str(model).split("/"))
    return f"{CATALOG_URL}/{slug}/endpoints"


def slim_endpoint(endpoint: Any) -> dict:
    """Keep only what the ranking reads, so the shared snapshot stays small."""
    source = endpoint if is_object(endpoint) else {}
    slim = {key: source[key] for key in ENDPOINT_FIELDS if key in source}
    if is_object(slim.get("pricing")):
        pricing = slim["pricing"]
        slim["pricing"] = {
            key: pricing[key] for key in ("prompt", "completion", "input_cache_read") if key in pricing
        }
    return slim


def http_fetch(url: str, timeout: float) -> Any:
    request = urllib.request.Request(
        url, headers={"Accept": "application/json", "User-Agent": USER_AGENT}
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        if response.status != 200:
            raise RuntimeError(f"HTTP {response.status}")
        return json.load(response)


def _usable(entry: Any, allow_empty: bool) -> bool:
    return is_object(entry) and isinstance(entry.get("endpoints"), list) and (allow_empty or bool(entry["endpoints"]))


def _list(value: Any) -> list[str]:
    if isinstance(value, list):
        return [js_string(item) for item in value]
    return [value] if isinstance(value, str) and value else []


def _usd(value: Any) -> str:
    return f"${value:.2f}" if isinstance(value, (int, float)) else "n/a"


def _per_million(value: Any) -> str:
    return f"{value * PER_MILLION:.4f}" if isinstance(value, (int, float)) else "n/a"


def _endpoint_ref(row: dict) -> str:
    return row.get("tag") or row["slug"]


def _spawn_thread(task: Callable[[], None]) -> None:
    threading.Thread(target=task, name="cheaproute-refresh", daemon=True).start()


class _Pending:
    def __init__(self) -> None:
        self._done = threading.Event()
        self.result: dict | None = None

    def finish(self, result: dict | None) -> None:
        self.result = result
        self._done.set()

    def wait(self, timeout: float | None) -> dict | None:
        self._done.wait(timeout)
        return self.result if self._done.is_set() else None


class Engine:
    def __init__(
        self,
        config: dict,
        directory: Path | str | None = None,
        fetch: Callable[[str, float], Any] = http_fetch,
        now: Callable[[], float] = now_ms,
        spawn: Callable[[Callable[[], None]], None] = _spawn_thread,
        harness: str = "hermes",
        backend: str = "openrouter",
    ) -> None:
        self.cfg = config
        self.harness = harness
        self.backend = backend
        self.dir = Path(directory) if directory else state_dir()
        if self.backend == nanogpt.BACKEND:
            self.dir /= nanogpt.BACKEND
        self._fetch = fetch
        self._now = now
        self._spawn = spawn
        self._lock = threading.RLock()
        self.models: dict[str, dict] = {}
        self.pins: dict[str, dict] = {}
        self._inflight: dict[str, _Pending] = {}
        self._failures: dict[str, float] = {}
        self._chosen: dict[str, dict] = {}
        self._notices: set[str] = set()
        self._status_written: dict[str, dict] = {}
        self._last_pin_persist = 0.0
        try:
            self.models.update(read_snapshot(self.dir))
            self.pins = dict(read_pins(self.dir))
        except Exception:
            pass

    def set_config(self, config: dict) -> None:
        self.cfg = config

    def log(self, line: str) -> None:
        if self.cfg.get("log"):
            log_line(self.dir, line)

    def _once(self, key: str, line: str) -> None:
        with self._lock:
            if key in self._notices and not self.cfg.get("debug"):
                return
            self._notices.add(key)
        self.log(line)

    def _refresh_ms(self) -> float:
        minutes = float(self.cfg.get("refreshMinutes") or 0)
        return (minutes if minutes > 0 else DEFAULT_REFRESH_MINUTES) * 60_000

    def _idle_ms(self) -> float:
        return max(0.0, float(self.cfg.get("pinIdleMinutes") or 0)) * 60_000

    def _fresh(self, entry: Any) -> bool:
        return _usable(entry, self.backend == nanogpt.BACKEND) and (
            self._now() - (entry.get("fetchedAt") or 0) < self._refresh_ms()
        )

    def _cooling_down(self, model: str) -> bool:
        failed = self._failures.get(model)
        return failed is not None and self._now() - failed < FAILURE_BACKOFF_MS

    def cached(self, model: str) -> dict | None:
        """Memory first; a stale entry is replaced by a fresher one on disk."""
        with self._lock:
            entry = self.models.get(model)
        if self._fresh(entry):
            return entry
        try:
            disk = read_snapshot(self.dir).get(model)
            allow_empty = self.backend == nanogpt.BACKEND
            if _usable(disk, allow_empty) and (
                not _usable(entry, allow_empty) or (disk.get("fetchedAt") or 0) > (entry.get("fetchedAt") or 0)
            ):
                with self._lock:
                    self.models[model] = disk
                entry = disk
        except Exception:
            pass
        return entry if _usable(entry, self.backend == nanogpt.BACKEND) else None

    def _start_refresh(self, model: str) -> _Pending:
        with self._lock:
            pending = self._inflight.get(model)
            if pending is not None:
                return pending
            pending = _Pending()
            self._inflight[model] = pending
        self._spawn(lambda: self._run_refresh(model, pending))
        return pending

    def _run_refresh(self, model: str, pending: _Pending) -> None:
        result = None
        try:
            if self.backend == nanogpt.BACKEND:
                payload = self._fetch(nanogpt.endpoint_url(model), FETCH_TIMEOUT_S)
                endpoints = nanogpt.endpoints(payload)
                if endpoints is None:
                    raise RuntimeError("invalid NanoGPT catalog")
            else:
                payload = self._fetch(endpoint_url(model), FETCH_TIMEOUT_S)
                data = payload.get("data") if is_object(payload) else None
                endpoints = data.get("endpoints") if is_object(data) else None
                if not isinstance(endpoints, list) or not endpoints:
                    raise RuntimeError("no endpoints")
                endpoints = [slim_endpoint(item) for item in endpoints]
            entry = {"endpoints": endpoints, "fetchedAt": self._now()}
            with self._lock:
                self.models[model] = entry
                self._failures.pop(model, None)
            try:
                save_snapshot_model(self.dir, model, entry, self.cfg.get("maxSnapshotModels"))
            except Exception as error:
                self.log(f"snapshot-write-failed {error}")
            self.log(f"refresh {model}: {len(endpoints)} endpoints")
            result = entry
        except Exception as error:
            with self._lock:
                self._failures[model] = self._now()
            self.log(f"refresh-failed {model}: {error}")
        finally:
            with self._lock:
                self._inflight.pop(model, None)
            pending.finish(result)

    def refresh(self, model: str) -> dict | None:
        """Fetch the catalog now and wait for it."""
        return self._start_refresh(model).wait(None)

    def ensure_model(self, model: str, wait: bool = True) -> dict | None:
        """
        Fresh: returned. Stale: returned while a background refresh runs.
        Older than HARD_STALE_PERIODS refreshes or missing: wait (bounded),
        so a new pin is not made on old prices. A recent failure skips both.
        """
        entry = self.cached(model)
        if entry and self._fresh(entry):
            return entry
        if self._cooling_down(model):
            return entry
        pending = self._start_refresh(model)
        hard_stale = (
            not entry
            or self._now() - (entry.get("fetchedAt") or 0) >= self._refresh_ms() * HARD_STALE_PERIODS
        )
        if not wait or not hard_stale:
            return entry
        timeout_ms = max(0.0, float(self.cfg.get("firstRequestTimeoutMs") or 0))
        return pending.wait(timeout_ms / 1000 if timeout_ms else None) or self.cached(model)

    def _persist_pins(self, force: bool) -> None:
        moment = self._now()
        if not force and moment - self._last_pin_persist < PIN_PERSIST_MS:
            return
        self._last_pin_persist = moment
        try:
            self.pins = dict(save_pins(self.dir, self.pins, moment, self._idle_ms()))
        except Exception as error:
            self.log(f"pins-write-failed {error}")

    def _write_status(self, key: str, row: dict) -> None:
        signature = f"{row['model']}|{','.join(row['order'])}|{row['pinned']}"
        last = self._status_written.get(key)
        if last and last["signature"] == signature and row["updatedAt"] - last["at"] < STATUS_PERSIST_MS:
            return
        try:
            save_status(self.dir, {key: row}, row["updatedAt"])
            self._status_written[key] = {"signature": signature, "at": row["updatedAt"]}
        except Exception as error:
            self.log(f"status-write-failed {error}")

    def setup(self) -> None:
        moment = self._now()
        with self._lock:
            expired = [key for key, pin in self.pins.items() if not pin_fresh(pin, moment, self._idle_ms())]
            for key in expired:
                del self.pins[key]
            if expired:
                self._persist_pins(True)
            count = len(self.pins)
        models = self.cfg.get("models")
        self.log(
            f"setup {self.harness} cached={len(self.models)} pins={count} "
            f"refresh={self.cfg.get('refreshMinutes')}m pinIdle={self.cfg.get('pinIdleMinutes')}m "
            f"models={','.join(models) if models is not None else 'all'}"
        )

    def route(
        self,
        model: Any,
        provider: Any = None,
        has_tools: bool = False,
        session_id: str | None = None,
        parent_session_id: str | None = None,
        max_output_tokens: float | None = None,
    ) -> dict | None:
        """Decide the provider preferences for one request, or None to leave it untouched."""
        cfg = self.cfg
        if not cfg.get("enabled"):
            return None
        is_nano = self.backend == nanogpt.BACKEND
        model_id = nanogpt.is_model_id if is_nano else is_model_id
        if not model_id(model):
            return None
        if cfg.get("models") is not None and model not in cfg["models"]:
            return None

        existing = provider if is_object(provider) else {}
        configured = request_for(cfg, model)
        if is_nano:
            if cfg.get("nanoGPT") is not True or nanogpt.has_explicit_provider(provider) or cfg.get("minUptime", 0) > 0:
                return None
            policy = nanogpt.request_policy(configured)
            if policy is None:
                return None
        else:
            policy = effective_policy(existing, configured)

        meta = self.ensure_model(model, True)
        if not meta:
            return None

        key = f"{session_id}|{model}" if session_id and cfg.get("pinSessions") else None

        def rank_options(require_tools: bool) -> dict:
            return {
                "usage": usage_for(cfg, model),
                "quantizations": policy["quantizations"],
                "maxPrice": policy["maxPrice"],
                "exclude": cfg.get("exclude"),
                "byok": None if is_nano else cfg.get("byok"),
                "fee": 0 if is_nano else cfg.get("openrouterFee"),
                "minUptime": cfg.get("minUptime"),
                "requireImplicitCaching": cfg.get("requireImplicitCaching"),
                "requireTools": require_tools,
            }

        only, ignore = existing.get("only"), existing.get("ignore")
        endpoints = meta["endpoints"]
        if is_nano and max_output_tokens is not None and max_output_tokens > 0:
            endpoints = [
                endpoint for endpoint in endpoints
                if endpoint.get("max_output_tokens") is None or max_output_tokens <= endpoint["max_output_tokens"]
            ]
        options = rank_options(has_tools or bool(key))
        candidates = filter_rows(rank_endpoints(endpoints, options), only, ignore)
        if not candidates and key and not has_tools:
            options = rank_options(False)
            candidates = filter_rows(rank_endpoints(endpoints, options), only, ignore)
        if not candidates:
            self._once(f"no-eligible|{model}", f"no-eligible {model}: request left unchanged")
            return None

        with self._lock:
            return self._decide(
                model, existing, policy, key, session_id, parent_session_id, meta, options, only, ignore, candidates
            )

    def _decide(
        self,
        model: str,
        existing: dict,
        policy: dict,
        key: str | None,
        session_id: str | None,
        parent_session_id: str | None,
        meta: dict,
        options: dict,
        only: Any,
        ignore: Any,
        candidates: list[dict],
    ) -> dict | None:
        cfg = self.cfg
        moment = self._now()
        idle = self._idle_ms()
        pin = self.pins.get(key) if key else None
        if pin and not pin_fresh(pin, moment, idle):
            del self.pins[key]
            self._persist_pins(True)
            self.log(f"pin expired {session_id} {model} -> {pin.get('provider')}")
            pin = None

        inherited = None
        if key and not pin and parent_session_id:
            parent = self.pins.get(f"{parent_session_id}|{model}")
            if parent and pin_fresh(parent, moment, idle):
                inherited = parent
        anchor = pin or inherited

        config_pins = _list((cfg.get("pins") or {}).get(model))
        rows = choose_order(
            candidates,
            {
                "pins": config_pins,
                "sessionPin": anchor.get("provider") if anchor else None,
                "chosen": None if key else self._chosen.get(model),
                "hysteresis": cfg.get("hysteresis"),
                "maxCandidates": cfg.get("maxCandidates"),
            },
        )
        if not rows:
            return None

        if (
            anchor
            and anchor.get("endpoint")
            and anchor.get("provider") == rows[0]["slug"]
            and anchor["endpoint"] != rows[0]["tag"]
        ):
            variant = next(
                (
                    endpoint
                    for endpoint in meta["endpoints"]
                    if is_object(endpoint) and js_string(endpoint.get("tag")) == anchor["endpoint"]
                ),
                None,
            )
            variant_rows = (
                filter_rows(rank_endpoints([variant], options), only, ignore)
                if variant is not None and ineligible_reason(variant, options) is None
                else []
            )
            if variant_rows:
                rows = [variant_rows[0]] + rows[1:]
            else:
                self.log(
                    f"pin variant {session_id} {model} {anchor['endpoint']} -> {rows[0]['tag']} | variant not eligible"
                )

        selected = rows[0]
        best = candidates[0]
        order = [_endpoint_ref(row) for row in rows]
        provider = build_provider(existing, order)
        if self.backend == nanogpt.BACKEND:
            provider["only"] = order
        provider.update(policy["fill"])

        if key:
            if pin and pin.get("provider") == selected["slug"]:
                self.pins[key] = {
                    **pin,
                    "endpoint": _endpoint_ref(selected),
                    "lastSeenAt": moment,
                    "score": selected["score"],
                }
                self._persist_pins(False)
                if best["slug"] != selected["slug"]:
                    self._once(
                        f"{key}|kept|{best['slug']}",
                        f"pin kept {session_id} {model} -> {selected['slug']} {_usd(selected['score'])} | "
                        f"best {best['slug']} {_usd(best['score'])} (cache protected)",
                    )
            else:
                if pin:
                    reason = "config pin" if config_pins else "pinned provider not eligible"
                    self.log(f"pin forced {session_id} {model} {pin.get('provider')} -> {selected['slug']} | {reason}")
                else:
                    source = (
                        f" | from {parent_session_id}"
                        if inherited and inherited.get("provider") == selected["slug"]
                        else ""
                    )
                    self.log(f"pin new {session_id} {model} -> {selected['slug']} {_usd(selected['score'])}{source}")
                self.pins[key] = {
                    "provider": selected["slug"],
                    "endpoint": _endpoint_ref(selected),
                    "createdAt": moment,
                    "lastSeenAt": moment,
                    "score": selected["score"],
                }
                self._persist_pins(True)
        else:
            self._chosen[model] = {"slug": selected["slug"], "score": selected["score"], "at": moment}

        status_key = session_id or f"{self.harness}:process"
        self._write_status(
            status_key,
            {
                "harness": self.harness,
                "model": model,
                "provider": selected["slug"],
                "providerName": selected["providerName"],
                "endpoint": _endpoint_ref(selected),
                "order": order,
                "best": best["slug"],
                "pinned": bool(key),
                "updatedAt": moment,
            },
        )
        replaced = " > ".join(map(str, existing["order"])) if isinstance(existing.get("order"), list) else "(none)"
        self._once(
            f"route|{status_key}|{model}|{selected['slug']}",
            f"route {status_key} {model} | {' > '.join(order)} | replaced {replaced} | "
            f"{selected['slug']} {_usd(selected['score'])} prompt={_per_million(selected['prompt'])} "
            f"cache_read={_per_million(selected['cacheRead'])} completion={_per_million(selected['completion'])}",
        )
        return {"provider": provider, "selected": selected, "best": best, "order": order, "pinned": bool(key)}
