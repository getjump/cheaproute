"""Normalize NanoGPT's public discovery and request controls for the router."""

from __future__ import annotations

import re
from sys import float_info
from typing import Any
from urllib.parse import quote, urlparse

from .router import is_object

BACKEND = "nanogpt"
CATALOG_URL = "https://api.nano-gpt.com/api/models"
_MODEL_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._~@+-]*(?:/[A-Za-z0-9][A-Za-z0-9._~@+-]*)?")
_PROVIDER_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]*")
_QUANTIZATIONS = {"int4", "fp4", "fp6", "int8", "fp8", "fp16", "bf16", "fp32", "unknown"}
_EXPLICIT_BODY = (
    "models", "routing", "provider_order", "caching", "stickyProvider", "stickyprovider",
    "promptCaching", "prompt_caching", "privacy", "zdr", "zero_data_retention", "zeroDataRetention",
    "data_collection", "dataCollection", "eu_inference", "euInference", "byok", "billing_mode", "billingMode",
    "background", "previous_response_id",
)
_EXPLICIT_HEADERS = {"x-provider", "x-billing-mode", "x-use-byok", "x-zdr", "x-zero-data-retention", "x-eu-inference"}


def matches_backend(provider: Any, base_url: Any) -> bool:
    if base_url:
        if not isinstance(base_url, str):
            return False
        url = urlparse(base_url)
        return (
            url.scheme == "https"
            and url.hostname in {"api.nano-gpt.com", "nano-gpt.com"}
            and url.port in (None, 443)
            and url.username is None
            and url.password is None
            and url.path.rstrip("/") == "/api/v1"
        )
    return isinstance(provider, str) and provider.strip().lower() in {BACKEND, "nano-gpt"}


def is_model_id(value: Any) -> bool:
    return isinstance(value, str) and len(value) <= 200 and _MODEL_ID.fullmatch(value) is not None


def endpoint_url(model: str) -> str:
    return f"{CATALOG_URL}/{quote(model, safe='')}/providers"


def has_explicit_provider(value: Any) -> bool:
    return value is not None and not (is_object(value) and not value)


def bypass_request(request: dict, body: dict) -> bool:
    for payload in (request, body):
        if has_explicit_provider(payload.get("provider")) or any(payload.get(key) is not None for key in _EXPLICIT_BODY):
            return True
        tools = payload.get("tools")
        if isinstance(tools, list) and any(
            is_object(tool) and isinstance(tool.get("type"), str) and tool["type"] not in ("function", "custom")
            for tool in tools
        ):
            return True
    for headers in (request.get("extra_headers"), request.get("headers")):
        if is_object(headers):
            for key in headers:
                if isinstance(key, str):
                    name = key.lower()
                    if name in _EXPLICIT_HEADERS or (name.startswith("x-byok-") and len(name) > 7):
                        return True
    return False


def requires_tools(request: dict, body: dict) -> bool:
    return any(
        any(isinstance(payload.get(key), list) and bool(payload[key]) for key in ("tools", "functions"))
        or any(payload.get(key) not in (None, "none") for key in ("tool_choice", "function_call"))
        for payload in (request, body)
    )


def max_output_budget(request: dict, body: dict) -> int | None:
    return max(
        (
            number
            for payload in (request, body)
            for field in ("max_tokens", "max_completion_tokens", "max_output_tokens")
            if (number := _positive_safe_integer(payload.get(field))) is not None
        ),
        default=None,
    )


def request_policy(configured: dict) -> dict | None:
    """Use only documented NanoGPT constraints; an unsupported policy opts out."""
    if configured.get("dataCollection") is not None:
        return None
    fill: dict[str, Any] = {}
    quantizations = configured.get("quantizations")
    if quantizations:
        if any(value not in _QUANTIZATIONS for value in quantizations):
            return None
        fill["quantizations"] = quantizations
    max_price = configured.get("maxPrice")
    if max_price:
        if any(_nonnegative_number(value) is None for value in max_price.values()):
            return None
        fill["max_price"] = max_price
    if isinstance(configured.get("allowFallbacks"), bool):
        fill["allow_fallbacks"] = configured["allowFallbacks"]
    return {"quantizations": fill.get("quantizations"), "maxPrice": max_price, "fill": fill}


def _nonnegative_number(value: Any) -> float | None:
    if type(value) in (int, float) and 0 <= value <= float_info.max:
        return value
    return None

def _positive_safe_integer(value: Any) -> int | None:
    if type(value) in (int, float) and 0 < value <= 2**53 - 1 and value % 1 == 0:
        return int(value)
    return None


def _pricing(row: dict, supports_caching: bool) -> dict | None:
    rates = row.get("pricing")
    if "effectivePricing" in row:
        effective = row["effectivePricing"]
        if not is_object(effective) or effective.get("currency") != "USD" or effective.get("unit") != "per_1k_tokens":
            return None
        rates = effective.get("effective_price")
    if not is_object(rates):
        return None
    prompt = _nonnegative_number(rates.get("inputPer1kTokens"))
    completion = _nonnegative_number(rates.get("outputPer1kTokens"))
    if prompt is None or completion is None:
        return None
    cache_read = prompt
    if supports_caching and rates.get("cacheReadInputPer1kTokens") is not None:
        cache_read = _nonnegative_number(rates["cacheReadInputPer1kTokens"])
        if cache_read is None:
            return None
    return {"prompt": prompt / 1000, "completion": completion / 1000, "input_cache_read": cache_read / 1000}


def endpoints(payload: Any) -> list[dict] | None:
    """None means discovery failed; an empty list authoritatively has no usable routes."""
    if not is_object(payload) or not isinstance(payload.get("supportsProviderSelection"), bool):
        return None
    if payload["supportsProviderSelection"] is False:
        return []
    providers = payload.get("providers")
    if not isinstance(providers, list):
        return None
    rows = []
    for row in providers:
        if not is_object(row) or row.get("available") is not True:
            continue
        provider = row.get("provider")
        if not isinstance(provider, str) or not _PROVIDER_ID.fullmatch(provider):
            continue
        features = row.get("features")
        features = features if is_object(features) else {}
        caching = (features.get("promptCaching"), row.get("supportsPromptCaching"))
        supports_caching = any(value is True for value in caching) and not any(value is False for value in caching)
        pricing = _pricing(row, supports_caching)
        if pricing is None:
            continue
        display_name = row.get("displayName")
        endpoint = {
            "tag": provider,
            "provider_name": display_name if isinstance(display_name, str) else provider,
            "pricing": pricing,
            "supports_implicit_caching": supports_caching,
        }
        if features.get("toolCalling") is True:
            endpoint["supported_parameters"] = ["tools"]
        if isinstance(row.get("quantization"), str):
            endpoint["quantization"] = row["quantization"]
        limit = _positive_safe_integer(row.get("maxOutputTokens"))
        if limit is not None:
            endpoint["max_output_tokens"] = limit
        rows.append(endpoint)
    return rows
