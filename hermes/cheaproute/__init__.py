"""
cheaproute for Hermes: an `llm_request` middleware that ranks provider
endpoints on OpenRouter and, when explicitly enabled, NanoGPT.

For OpenRouter, Hermes' sticky key in `extra_body.session_id` survives context
compression. NanoGPT uses the Hermes session ID and leaves explicit routing
controls untouched.
"""

from __future__ import annotations

import logging
import os
import threading
from typing import Any
from urllib.parse import urlparse

from . import nanogpt
from .config import config_path, load_hermes_config
from .engine import Engine

__all__ = ["register", "on_llm_request", "handle_request", "get_engine"]

logger = logging.getLogger("cheaproute")

_lock = threading.Lock()
_engines: dict[str, Engine] = {}
_config: dict | None = None
_config_stamp: tuple | None = None


def _stamp() -> tuple:
    path = config_path()
    try:
        info = os.stat(path)
        return (str(path), info.st_mtime_ns, info.st_size)
    except OSError:
        return (str(path), None, None)


def get_engine(backend: str = "openrouter") -> Engine | None:
    """Keep process engines independent; pick up config edits on the next request."""
    global _config, _config_stamp
    with _lock:
        stamp = _stamp()
        if _config is None or stamp != _config_stamp:
            _config = load_hermes_config()
            _config_stamp = stamp
            for existing in _engines.values():
                existing.set_config(_config)
                existing.log("config reloaded")
        if backend == nanogpt.BACKEND and not (_config["enabled"] and _config["nanoGPT"]):
            return None
        router = _engines.get(backend)
        if router is None:
            router = Engine(_config, backend=backend)
            router.setup()
            _engines[backend] = router
        return router


def is_openrouter(provider: Any, base_url: Any) -> bool:
    if isinstance(provider, str) and provider.strip().lower() == "openrouter":
        return True
    if isinstance(base_url, str) and base_url:
        host = (urlparse(base_url).hostname or "").lower()
        return host == "openrouter.ai" or host.endswith(".openrouter.ai")
    return False


def handle_request(router: Engine, request: Any, session_id: Any = None) -> dict | None:
    """The rewritten request, or None to leave it untouched. Exported for tests."""
    if not isinstance(request, dict):
        return None
    model = request.get("model")
    body = request.get("extra_body")
    if body is not None and not isinstance(body, dict):
        return None
    is_nano = router.backend == nanogpt.BACKEND
    body = body or {}
    if is_nano and nanogpt.bypass_request(request, body):
        return None
    sticky = body.get("session_id") if not is_nano else None
    key = sticky if isinstance(sticky, str) and sticky else session_id if isinstance(session_id, str) and session_id else None
    tools = request.get("tools")
    has_tools = isinstance(tools, list) and bool(tools)
    max_output_tokens = None
    if is_nano:
        has_tools = nanogpt.requires_tools(request, body)
        max_output_tokens = nanogpt.max_output_budget(request, body)
    decision = router.route(
        model=model,
        provider=body.get("provider"),
        has_tools=has_tools,
        session_id=key,
        max_output_tokens=max_output_tokens,
    )
    if not decision:
        return None
    return {**request, "extra_body": {**body, "provider": decision["provider"]}}


def on_llm_request(
    request: Any = None,
    provider: Any = None,
    base_url: Any = None,
    session_id: Any = None,
    api_mode: Any = None,
    **_: Any,
) -> dict | None:
    """Hermes `llm_request` middleware; any failure leaves the request untouched."""
    router = None
    try:
        if nanogpt.matches_backend(provider, base_url):
            if api_mode not in (None, "chat_completions"):
                return None
            backend = nanogpt.BACKEND
        elif is_openrouter(provider, base_url):
            backend = "openrouter"
        else:
            return None
        router = get_engine(backend)
        if router is None:
            return None
        rewritten = handle_request(router, request, session_id)
        if rewritten is None:
            return None
        order = rewritten["extra_body"]["provider"].get("order") or []
        return {"request": rewritten, "source": "cheaproute", "reason": f"order {order[0] if order else '-'}"}
    except Exception as error:
        logger.debug("cheaproute middleware failed", exc_info=True)
        try:
            if router is not None:
                router.log(f"hook-error {type(error).__name__}: {error}")
        except Exception:
            pass
        return None


def register(ctx: Any) -> None:
    ctx.register_middleware("llm_request", on_llm_request)
