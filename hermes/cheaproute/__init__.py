"""
cheaproute for Hermes: an `llm_request` middleware that rewrites OpenRouter's
`provider.order` per request with the cheapest cache-aware endpoint and pins
each conversation to it.

Hermes builds `extra_body.provider` from `provider_routing` and puts its
OpenRouter sticky key in `extra_body.session_id`. That key survives context
compression, so it is the pin key. Fields already in the request win; the
cheaproute config only fills the gaps, like in OpenCode and omp.
"""

from __future__ import annotations

import logging
import os
import threading
from typing import Any
from urllib.parse import urlparse

from .config import config_path, load_hermes_config
from .engine import Engine

__all__ = ["register", "on_llm_request", "handle_request", "get_engine"]

logger = logging.getLogger("cheaproute")

_lock = threading.Lock()
_engine: Engine | None = None
_config_stamp: tuple | None = None


def _stamp() -> tuple:
    path = config_path()
    try:
        info = os.stat(path)
        return (str(path), info.st_mtime_ns, info.st_size)
    except OSError:
        return (str(path), None, None)


def get_engine() -> Engine:
    """The process engine; a changed config file is picked up on the next request."""
    global _engine, _config_stamp
    with _lock:
        stamp = _stamp()
        if _engine is None:
            _engine = Engine(load_hermes_config())
            _config_stamp = stamp
            _engine.setup()
        elif stamp != _config_stamp:
            _engine.set_config(load_hermes_config())
            _config_stamp = stamp
            _engine.log("config reloaded")
        return _engine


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
    body = dict(body or {})
    sticky = body.get("session_id")
    key = sticky if isinstance(sticky, str) and sticky else session_id if isinstance(session_id, str) and session_id else None
    tools = request.get("tools")
    decision = router.route(
        model=model,
        provider=body.get("provider"),
        has_tools=isinstance(tools, list) and len(tools) > 0,
        session_id=key,
    )
    if not decision:
        return None
    body["provider"] = decision["provider"]
    return {**request, "extra_body": body}


def on_llm_request(
    request: Any = None,
    provider: Any = None,
    base_url: Any = None,
    session_id: Any = None,
    **_: Any,
) -> dict | None:
    """Hermes `llm_request` middleware; any failure leaves the request untouched."""
    try:
        if not is_openrouter(provider, base_url):
            return None
        router = get_engine()
        rewritten = handle_request(router, request, session_id)
        if rewritten is None:
            return None
        order = rewritten["extra_body"]["provider"].get("order") or []
        return {"request": rewritten, "source": "cheaproute", "reason": f"order {order[0] if order else '-'}"}
    except Exception as error:
        logger.debug("cheaproute middleware failed", exc_info=True)
        try:
            if _engine is not None:
                _engine.log(f"hook-error {type(error).__name__}: {error}")
        except Exception:
            pass
        return None


def register(ctx: Any) -> None:
    ctx.register_middleware("llm_request", on_llm_request)
