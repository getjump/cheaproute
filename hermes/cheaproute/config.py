"""
Configuration loading, a port of the parts of src/config.js the engine reads.

The Hermes view is built like the OpenCode and omp views: top-level keys are
the defaults and the `hermes` section may override any routing key.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from .router import DEFAULT_USAGE, js_string, to_number

APP = "cheaproute"

REQUEST_DEFAULTS = {
    "quantizations": [],
    "maxPrice": None,
    "dataCollection": None,
    "allowFallbacks": None,
}

ROUTING_DEFAULTS = {
    "refreshMinutes": 30,
    "firstRequestTimeoutMs": 8000,
    "hysteresis": 0.05,
    "maxCandidates": 8,
    "maxSnapshotModels": 12,
    "minUptime": 0,
    "requireImplicitCaching": True,
    "pinSessions": True,
    "pinIdleMinutes": 60,
    "openrouterFee": 0.055,
}

NUMBER_KEYS = [
    "refreshMinutes",
    "firstRequestTimeoutMs",
    "hysteresis",
    "maxCandidates",
    "maxSnapshotModels",
    "minUptime",
    "pinIdleMinutes",
    "openrouterFee",
]

BOOLEAN_KEYS = ["log", "debug", "requireImplicitCaching", "pinSessions", "nanoGPT"]

USAGE_KEYS = ["uncachedInput", "cacheRead", "output"]

DEFAULTS: dict[str, Any] = {
    "enabled": True,
    "log": True,
    "debug": False,
    "nanoGPT": False,
    **ROUTING_DEFAULTS,
    "models": None,
    "exclude": [],
    "byok": [],
    "pins": {},
    "usage": dict(DEFAULT_USAGE),
    "usageByModel": {},
    "request": dict(REQUEST_DEFAULTS),
    "requestByModel": {},
    "providerNames": {},
}


def home() -> Path:
    return Path(os.environ.get("HOME") or Path.home())


def config_path() -> Path:
    explicit = os.environ.get("CHEAPROUTE_CONFIG")
    if explicit:
        return Path(explicit)
    config_home = os.environ.get("XDG_CONFIG_HOME") or str(home() / ".config")
    return Path(config_home) / APP / "config.json"


def state_dir() -> Path:
    explicit = os.environ.get("CHEAPROUTE_STATE")
    if explicit:
        return Path(explicit)
    state_home = os.environ.get("XDG_STATE_HOME") or str(home() / ".local" / "state")
    return Path(state_home) / APP


def _object(value: Any) -> dict:
    return value if isinstance(value, dict) else {}


def _number(value: Any, fallback: Any) -> Any:
    if isinstance(value, bool):
        return fallback
    if isinstance(value, (int, float)) or (isinstance(value, str) and value.strip()):
        parsed = to_number(value)
        return parsed if parsed is not None else fallback
    return fallback


def _bool(value: Any, fallback: Any) -> Any:
    return value if isinstance(value, bool) else fallback


def _strings(value: Any, fallback: Any) -> Any:
    return [js_string(item) for item in value] if isinstance(value, list) else fallback


def _model_list(value: Any, fallback: Any) -> Any:
    if value is None:
        return None
    return _strings(value, fallback)


def _price_cap(value: Any) -> dict | None:
    raw = _object(value)
    cap = {}
    for key in ("prompt", "completion"):
        parsed = _number(raw.get(key), None)
        if parsed is not None:
            cap[key] = parsed
    return cap or None


def normalize_usage(raw: Any, base: dict | None = None) -> dict:
    base = base or DEFAULT_USAGE
    usage = _object(raw)
    return {key: _number(usage.get(key), base[key]) for key in USAGE_KEYS}


def normalize_request(raw: Any, base: dict | None = None) -> dict:
    request = _object(raw)
    result = {**REQUEST_DEFAULTS, **(base or REQUEST_DEFAULTS)}
    if "quantizations" in request:
        value = request["quantizations"]
        result["quantizations"] = [] if value is None else _strings(value, [])
    price_key = "maxPrice" if "maxPrice" in request else "max_price" if "max_price" in request else None
    if price_key:
        result["maxPrice"] = _price_cap(request[price_key])
    data_key = (
        "dataCollection"
        if "dataCollection" in request
        else "data_collection"
        if "data_collection" in request
        else None
    )
    if data_key:
        value = request[data_key]
        result["dataCollection"] = value if isinstance(value, str) else None
    fallback_key = (
        "allowFallbacks"
        if "allowFallbacks" in request
        else "allow_fallbacks"
        if "allow_fallbacks" in request
        else None
    )
    if fallback_key:
        result["allowFallbacks"] = _bool(request[fallback_key], None)
    return result


def _routing_layer(raw: Any, base: dict) -> dict:
    source = _object(raw)
    layer: dict[str, Any] = {}
    for key in NUMBER_KEYS:
        layer[key] = _number(source.get(key), base[key])
    for key in BOOLEAN_KEYS:
        layer[key] = _bool(source.get(key), base[key])
    layer["models"] = _model_list(source["models"], base["models"]) if "models" in source else base["models"]
    layer["exclude"] = _strings(source.get("exclude"), base["exclude"])
    layer["byok"] = _strings(source.get("byok"), base["byok"])
    layer["pins"] = {**base["pins"], **_object(source.get("pins"))}
    layer["usage"] = normalize_usage(source.get("usage"), base["usage"])
    layer["usageByModel"] = {**base["usageByModel"], **_object(source.get("usageByModel"))}
    layer["request"] = normalize_request(source.get("request"), base["request"])
    layer["requestByModel"] = {**base["requestByModel"], **_object(source.get("requestByModel"))}
    layer["providerNames"] = {**base["providerNames"], **_object(source.get("providerNames"))}
    return layer


def harness_view(raw: Any, harness: str = "hermes") -> dict:
    """The routing view one harness runs with."""
    file = _object(raw)
    top = {"enabled": _bool(file.get("enabled"), DEFAULTS["enabled"]), **_routing_layer(file, DEFAULTS)}
    section = _object(file.get(harness))
    return {
        "harness": harness,
        **_routing_layer(section, top),
        "enabled": top["enabled"] and _bool(section.get("enabled"), True),
    }


def read_config_file(file: Path | None = None) -> dict:
    """A missing file means defaults; a broken one is reported and also means defaults."""
    path = file or config_path()
    try:
        text = Path(path).read_text(encoding="utf-8")
    except FileNotFoundError:
        return {"raw": {}, "exists": False, "error": None}
    except OSError as error:
        return {"raw": {}, "exists": False, "error": error}
    try:
        return {"raw": json.loads(text), "exists": True, "error": None}
    except ValueError as error:
        return {"raw": {}, "exists": True, "error": error}


def load_hermes_config(file: Path | None = None) -> dict:
    return harness_view(read_config_file(file)["raw"], "hermes")


def usage_for(view: dict, model: str) -> dict:
    return normalize_usage(_object(view.get("usageByModel")).get(model), view["usage"])


def request_for(view: dict, model: str) -> dict:
    return normalize_request(_object(view.get("requestByModel")).get(model), view["request"])
