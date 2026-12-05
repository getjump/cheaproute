"""
Pure routing math, a port of src/router.js.

Keep this file behaviorally identical to the JavaScript version; the shared
fixtures in test/fixtures/parity.json are run by both test suites.
"""

from __future__ import annotations

import math
import re
from typing import Any

PER_MILLION = 1_000_000

DEFAULT_USAGE = {
    "uncachedInput": 15_000_000,
    "cacheRead": 85_000_000,
    "output": 1_000_000,
}

_NUMBER = re.compile(r"[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?")


def is_object(value: Any) -> bool:
    return isinstance(value, dict)


def lower_list(values: Any) -> list[str]:
    return [js_string(value).lower() for value in values] if isinstance(values, list) else []


def js_string(value: Any) -> str:
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def to_number(value: Any) -> float | None:
    """Numbers or numeric strings; null, booleans, empty and invalid become None."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        number = float(value)
        return number if math.isfinite(number) else None
    if not isinstance(value, str):
        return None
    trimmed = value.strip()
    if not trimmed or not _NUMBER.fullmatch(trimmed):
        return None
    number = float(trimmed)
    return number if math.isfinite(number) else None


def provider_slug(endpoint: Any) -> str:
    """OpenRouter provider slug (the tag prefix), used for pins and filters."""
    endpoint = endpoint if is_object(endpoint) else {}
    tag = js_string(endpoint.get("tag") or "")
    head = tag.split("/")[0].strip()
    if head:
        return head.lower()
    name = js_string(endpoint.get("provider_name") or "").lower()
    return re.sub(r"^-|-$", "", re.sub(r"[^a-z0-9]+", "-", name))


MODEL_ID = re.compile(r"[A-Za-z0-9~@][A-Za-z0-9._~@+-]*/[A-Za-z0-9][A-Za-z0-9._~@:+-]*")


def is_model_id(value: Any) -> bool:
    return isinstance(value, str) and len(value) <= 200 and MODEL_ID.fullmatch(value) is not None


def above_cap(per_token: float, per_million_cap: float) -> bool:
    return per_token * PER_MILLION - per_million_cap > 1e-9 * max(1.0, abs(per_million_cap))


def base_rates(endpoint: Any) -> dict[str, float | None]:
    """Base per-token rates. A missing cache-read price means billed as input."""
    pricing = (endpoint or {}).get("pricing") if is_object(endpoint) else None
    pricing = pricing if is_object(pricing) else {}
    prompt = to_number(pricing.get("prompt"))
    completion = to_number(pricing.get("completion"))
    cache_read = to_number(pricing.get("input_cache_read"))
    return {
        "prompt": prompt,
        "completion": completion,
        "cacheRead": prompt if cache_read is None else cache_read,
    }


def estimate_cost(endpoint: Any, usage: Any = None) -> float | None:
    """Projected USD cost for the workload, or None if the price is unusable."""
    rates = base_rates(endpoint)
    if rates["prompt"] is None or rates["completion"] is None or rates["cacheRead"] is None:
        return None
    weights = usage if is_object(usage) else DEFAULT_USAGE
    score = (
        (to_number(weights.get("uncachedInput")) or 0) * rates["prompt"]
        + (to_number(weights.get("cacheRead")) or 0) * rates["cacheRead"]
        + (to_number(weights.get("output")) or 0) * rates["completion"]
    )
    return score if math.isfinite(score) else None


def ineligible_reason(endpoint: Any, options: dict | None = None) -> str | None:
    """Why an endpoint is not eligible, or None when it is."""
    options = options or {}
    if not is_object(endpoint):
        return "malformed endpoint"
    status = to_number(endpoint.get("status"))
    if status is not None and status < 0:
        return "endpoint down"

    rates = base_rates(endpoint)
    if rates["prompt"] is None or rates["completion"] is None:
        return "no price"
    if rates["prompt"] < 0 or rates["completion"] < 0 or (rates["cacheRead"] is not None and rates["cacheRead"] < 0):
        return "no price"

    if options.get("requireImplicitCaching") is not False and endpoint.get("supports_implicit_caching") is False:
        return "no implicit caching"

    wanted = lower_list(options.get("quantizations"))
    if wanted:
        actual = js_string(endpoint.get("quantization") or "unknown").lower()
        if actual not in wanted:
            return f"quantization {actual}"

    excluded = lower_list(options.get("exclude"))
    if excluded:
        slug = provider_slug(endpoint)
        tag = js_string(endpoint.get("tag") or "").lower()
        if slug in excluded or (tag and tag in excluded):
            return "excluded"

    max_price = options.get("maxPrice") if is_object(options.get("maxPrice")) else {}
    max_prompt = to_number(max_price.get("prompt"))
    max_completion = to_number(max_price.get("completion"))
    if max_prompt is not None and above_cap(rates["prompt"], max_prompt):
        return "prompt price above max_price"
    if max_completion is not None and above_cap(rates["completion"], max_completion):
        return "completion price above max_price"

    min_uptime = to_number(options.get("minUptime"))
    if min_uptime is not None and min_uptime > 0:
        uptime = to_number(endpoint.get("uptime_last_5m"))
        if uptime is None:
            uptime = to_number(endpoint.get("uptime_last_30m"))
        if uptime is not None and uptime < min_uptime:
            return "uptime below minUptime"

    if options.get("requireTools"):
        params = endpoint.get("supported_parameters")
        params = params if isinstance(params, list) else []
        choice = endpoint.get("supports_tool_choice")
        tools_ok = "tools" in params or (
            is_object(choice) and (choice.get("auto") is True or choice.get("function") is True)
        )
        if not tools_ok:
            return "no tool support"

    return None


def eligible(endpoint: Any, options: dict | None = None) -> bool:
    return ineligible_reason(endpoint, options) is None


def _tier(row: dict) -> int:
    return 1 if row["serviceTier"] else 0


def rank_endpoints(endpoints: Any, options: dict | None = None) -> list[dict]:
    """Filter, dedupe by provider slug and sort cheapest-first."""
    options = options or {}
    usage = options.get("usage") or DEFAULT_USAGE
    byok = set(lower_list(options.get("byok")))
    fee = to_number(options.get("fee"))
    fee = max(0, fee if fee is not None else 0)
    by_slug: dict[str, dict] = {}
    for endpoint in endpoints if isinstance(endpoints, list) else []:
        if not eligible(endpoint, options):
            continue
        slug = provider_slug(endpoint)
        if not slug:
            continue
        cost = estimate_cost(endpoint, usage)
        if cost is None:
            continue
        rates = base_rates(endpoint)
        tag = js_string(endpoint["tag"]) if endpoint.get("tag") else slug
        own_key = slug in byok or tag.lower() in byok
        row = {
            "slug": slug,
            "tag": tag,
            "providerName": endpoint.get("provider_name") or slug,
            "score": cost if own_key else cost * (1 + fee),
            "cost": cost,
            "byok": own_key,
            "prompt": rates["prompt"],
            "completion": rates["completion"],
            "cacheRead": rates["cacheRead"],
            "quantization": endpoint.get("quantization") or None,
            "serviceTier": endpoint.get("service_tier") or None,
            "uptime5m": to_number(endpoint.get("uptime_last_5m")),
        }
        previous = by_slug.get(slug)
        if previous is None:
            by_slug[slug] = row
        elif _tier(row) < _tier(previous) or (
            _tier(row) == _tier(previous) and row["score"] < previous["score"]
        ):
            by_slug[slug] = row
    return sorted(by_slug.values(), key=lambda row: (row["score"], row["slug"]))


def _matches(row: dict, values: set[str]) -> bool:
    return row["slug"] in values or js_string(row["tag"]).lower() in values


def filter_rows(ranked: Any, only: Any = None, ignore: Any = None) -> list[dict]:
    """Apply the request's own only/ignore lists (base slug or full tag)."""
    only_set = set(lower_list(only))
    ignore_set = set(lower_list(ignore))
    return [
        row
        for row in (ranked if isinstance(ranked, list) else [])
        if not _matches(row, ignore_set) and (not only_set or _matches(row, only_set))
    ]


def choose_order(ranked: list[dict], options: dict | None = None) -> list[dict]:
    """Config pins win; then the session pin; then sessionless hysteresis."""
    options = options or {}
    filtered = filter_rows(ranked, options.get("only"), options.get("ignore"))
    if not filtered:
        return []

    pins = set(lower_list(options.get("pins")))
    session_pin = options.get("sessionPin")
    chosen = options.get("chosen")
    if pins and any(_matches(row, pins) for row in filtered):
        filtered = [row for row in filtered if _matches(row, pins)] + [
            row for row in filtered if not _matches(row, pins)
        ]
    elif session_pin:
        wanted = js_string(session_pin).lower()
        pinned = next((row for row in filtered if row["slug"] == wanted), None)
        if pinned is not None:
            filtered = [pinned] + [row for row in filtered if row is not pinned]
    elif is_object(chosen) and chosen.get("slug"):
        best = filtered[0]
        current = next((row for row in filtered if row["slug"] == chosen["slug"]), None)
        hysteresis = to_number(options.get("hysteresis")) or 0
        if (
            current is not None
            and current["slug"] != best["slug"]
            and current["score"] <= best["score"] * (1 + hysteresis)
        ):
            filtered = [current] + [row for row in filtered if row["slug"] != current["slug"]]

    limit = to_number(options.get("maxCandidates"))
    limit = max(1, int(limit) if limit is not None else 8)
    return filtered[:limit]


def pin_fresh(pin: Any, now: float, idle_ms: float) -> bool:
    """True when a session pin is still inside its idle window."""
    if not is_object(pin):
        return False
    last = pin.get("lastSeenAt")
    if isinstance(last, bool) or not isinstance(last, (int, float)) or not math.isfinite(last):
        return False
    if not isinstance(idle_ms, (int, float)) or not math.isfinite(idle_ms) or idle_ms <= 0:
        return False
    return now - last <= idle_ms


def _has_price_cap(value: Any) -> bool:
    return is_object(value) and (
        to_number(value.get("prompt")) is not None or to_number(value.get("completion")) is not None
    )


def effective_policy(existing: Any, configured: Any = None) -> dict:
    """Request preferences win; the configured policy only fills the gaps."""
    request = existing if is_object(existing) else {}
    policy = configured if is_object(configured) else {}
    fill: dict[str, Any] = {}

    quantizations = None
    if isinstance(request.get("quantizations"), list):
        quantizations = request["quantizations"]
    elif isinstance(policy.get("quantizations"), list) and policy["quantizations"]:
        quantizations = policy["quantizations"]
        fill["quantizations"] = policy["quantizations"]

    max_price = None
    if is_object(request.get("max_price")):
        max_price = request["max_price"]
    elif _has_price_cap(policy.get("maxPrice")):
        max_price = policy["maxPrice"]
        fill["max_price"] = policy["maxPrice"]

    if not isinstance(request.get("data_collection"), str) and policy.get("dataCollection") in (
        "deny",
        "allow",
    ):
        fill["data_collection"] = policy["dataCollection"]

    if not isinstance(request.get("allow_fallbacks"), bool) and isinstance(
        policy.get("allowFallbacks"), bool
    ):
        fill["allow_fallbacks"] = policy["allowFallbacks"]

    return {"quantizations": quantizations, "maxPrice": max_price, "fill": fill}


def build_provider(existing: Any, order: Any) -> dict:
    """Merge the computed order into the request's provider preferences."""
    result = dict(existing) if is_object(existing) else {}
    if isinstance(order, list) and order:
        result["order"] = order
        result.pop("sort", None)
    return result
