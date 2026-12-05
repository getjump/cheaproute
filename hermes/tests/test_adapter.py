import json
import os
import tempfile
import unittest
from pathlib import Path

from support import FakeFetch, load_fixture, make_engine

import cheaproute
from cheaproute import handle_request, is_openrouter, on_llm_request

MODEL = "vendor/model-a"
CACHE_HEAVY = {"usage": {"uncachedInput": 3_000_000, "cacheRead": 97_000_000, "output": 1_000_000}}


def catalog():
    return next(case for case in load_fixture()["cases"] if case["name"].startswith("cache-heavy"))["catalog"]


def chat_request(**extra_body):
    return {
        "model": MODEL,
        "messages": [{"role": "user", "content": "hi"}],
        "tools": [{"type": "function", "function": {"name": "x"}}],
        "extra_body": {"reasoning": {"enabled": True}, **extra_body},
    }


class HandleRequestTest(unittest.TestCase):
    def setUp(self):
        self.engine, self.fetch, self.clock, self.dir = make_engine(CACHE_HEAVY, endpoints=catalog())

    def test_rewrites_provider_and_keeps_other_fields(self):
        request = chat_request(session_id="sticky-1", provider={"only": ["cheap", "fast"], "sort": "price"})
        out = handle_request(self.engine, request, "physical-1")
        provider = out["extra_body"]["provider"]
        self.assertEqual(provider["order"][0], "cheap/fp8")
        self.assertEqual(provider["only"], ["cheap", "fast"])
        self.assertNotIn("sort", provider)
        self.assertEqual(out["extra_body"]["reasoning"], {"enabled": True})
        self.assertEqual(out["extra_body"]["session_id"], "sticky-1")
        self.assertEqual(out["messages"], request["messages"])
        self.assertEqual(request["extra_body"]["provider"], {"only": ["cheap", "fast"], "sort": "price"})
        self.assertIn("sticky-1|" + MODEL, self.engine.pins)
        self.assertNotIn("physical-1|" + MODEL, self.engine.pins)

    def test_falls_back_to_the_hermes_session_id(self):
        handle_request(self.engine, {"model": MODEL, "tools": [{}]}, "physical-1")
        self.assertIn("physical-1|" + MODEL, self.engine.pins)

    def test_leaves_unroutable_requests_untouched(self):
        self.assertIsNone(handle_request(self.engine, None))
        self.assertIsNone(handle_request(self.engine, {"model": MODEL, "extra_body": "x"}))
        self.assertIsNone(handle_request(self.engine, {"model": "no-slash"}))
        engine, _, _, _ = make_engine(CACHE_HEAVY, endpoints=[])
        self.assertIsNone(handle_request(engine, chat_request()))

    def test_detects_openrouter(self):
        self.assertTrue(is_openrouter("openrouter", None))
        self.assertTrue(is_openrouter("custom", "https://openrouter.ai/api/v1"))
        self.assertFalse(is_openrouter("anthropic", "https://api.anthropic.com"))
        self.assertFalse(is_openrouter(None, "https://openrouter.ai.evil.example/v1"))


class MiddlewareTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="cheaproute-mw-"))
        self.config = self.tmp / "config.json"
        self.env = {key: os.environ.get(key) for key in ("CHEAPROUTE_CONFIG", "CHEAPROUTE_STATE")}
        os.environ["CHEAPROUTE_CONFIG"] = str(self.config)
        os.environ["CHEAPROUTE_STATE"] = str(self.tmp / "state")
        self.write_config({**CACHE_HEAVY, "log": True})
        cheaproute._engine = None
        cheaproute._config_stamp = None
        self.fetch = FakeFetch(catalog())
        original = cheaproute.Engine

        def factory(config, **kwargs):
            return original(config, fetch=self.fetch, spawn=lambda task: task(), **kwargs)

        cheaproute.Engine = factory
        self.addCleanup(setattr, cheaproute, "Engine", original)

    def tearDown(self):
        for key, value in self.env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        cheaproute._engine = None

    def write_config(self, raw):
        self.config.write_text(json.dumps(raw))
        stamp = os.stat(self.config).st_mtime_ns
        os.utime(self.config, ns=(stamp, stamp + 1_000_000_000))

    def test_routes_openrouter_and_ignores_other_providers(self):
        out = on_llm_request(request=chat_request(session_id="s"), provider="openrouter", session_id="s")
        self.assertEqual(out["source"], "cheaproute")
        self.assertEqual(out["request"]["extra_body"]["provider"]["order"][0], "cheap/fp8")
        self.assertIsNone(on_llm_request(request=chat_request(), provider="anthropic", base_url="https://api.anthropic.com"))

    def test_a_changed_config_applies_without_restart(self):
        self.assertIsNotNone(on_llm_request(request=chat_request(session_id="s"), provider="openrouter"))
        self.write_config({**CACHE_HEAVY, "hermes": {"enabled": False}})
        self.assertIsNone(on_llm_request(request=chat_request(session_id="s"), provider="openrouter"))
        self.write_config({**CACHE_HEAVY, "models": ["other/model"]})
        self.assertIsNone(on_llm_request(request=chat_request(session_id="s"), provider="openrouter"))
        self.write_config(CACHE_HEAVY)
        self.assertIsNotNone(on_llm_request(request=chat_request(session_id="s"), provider="openrouter"))

    def test_a_failure_leaves_the_request_untouched(self):
        on_llm_request(request=chat_request(session_id="s"), provider="openrouter")

        def broken(**_):
            raise RuntimeError("boom")

        cheaproute._engine.route = broken
        self.assertIsNone(on_llm_request(request=chat_request(session_id="s"), provider="openrouter"))
        log = (self.tmp / "state" / "hermes-router.log").read_text()
        self.assertIn("hook-error RuntimeError: boom", log)

    def test_register_adds_request_middleware(self):
        calls = []

        class Ctx:
            def register_middleware(self, kind, callback):
                calls.append((kind, callback))

        cheaproute.register(Ctx())
        self.assertEqual(calls, [("llm_request", on_llm_request)])


if __name__ == "__main__":
    unittest.main()
