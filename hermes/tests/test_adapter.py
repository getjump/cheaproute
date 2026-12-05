import json
import os
import tempfile
import unittest
from pathlib import Path

from support import FakeFetch, load_fixture, make_engine

import cheaproute
from cheaproute import handle_request, is_openrouter, on_llm_request
from cheaproute.state import read_pins, read_snapshot, read_status

MODEL = "vendor/model-a"
CACHE_HEAVY = {"usage": {"uncachedInput": 3_000_000, "cacheRead": 97_000_000, "output": 1_000_000}}
NANO_URL = "https://api.nano-gpt.com/api/v1"


def catalog():
    return next(case for case in load_fixture()["cases"] if case["name"].startswith("cache-heavy"))["catalog"]


def nano_row(provider, input_price, **overrides):
    return {
        "provider": provider,
        "available": True,
        "pricing": {
            "inputPer1kTokens": input_price,
            "outputPer1kTokens": 0.001,
            "cacheReadInputPer1kTokens": input_price / 5,
        },
        "features": {"promptCaching": True, "toolCalling": True},
        "quantization": "fp8",
        "maxOutputTokens": 2048,
        **overrides,
    }


def nano_catalog(*providers):
    return {"canonicalId": MODEL, "supportsProviderSelection": True, "providers": list(providers)}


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
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="cheaproute-mw-")))
        self.config = self.tmp / "config.json"
        self.env = {key: os.environ.get(key) for key in ("CHEAPROUTE_CONFIG", "CHEAPROUTE_STATE")}
        os.environ["CHEAPROUTE_CONFIG"] = str(self.config)
        os.environ["CHEAPROUTE_STATE"] = str(self.tmp / "state")
        self.write_config({**CACHE_HEAVY, "log": True})
        cheaproute._engines.clear()
        cheaproute._config = None
        cheaproute._config_stamp = None
        self.fetch = FakeFetch(catalog())
        self.nano_fetch = FakeFetch(nano_catalog(nano_row("NanoPrimary", 0.0004)), "nanogpt")
        original = cheaproute.Engine

        def factory(config, **kwargs):
            fetch = self.nano_fetch if kwargs.get("backend") == "nanogpt" else self.fetch
            return original(config, fetch=fetch, spawn=lambda task: task(), **kwargs)

        cheaproute.Engine = factory
        self.addCleanup(setattr, cheaproute, "Engine", original)

    def tearDown(self):
        for key, value in self.env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        cheaproute._engines.clear()
        cheaproute._config = None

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

        cheaproute.get_engine().route = broken
        self.assertIsNone(on_llm_request(request=chat_request(session_id="s"), provider="openrouter"))
        log = (self.tmp / "state" / "hermes-router.log").read_text()
        self.assertIn("hook-error RuntimeError: boom", log)

    def test_nanogpt_requires_boolean_opt_in_and_the_real_chat_route(self):
        request = {**chat_request(), "model": "model-a"}
        self.assertIsNone(on_llm_request(request=request, provider="custom", base_url=NANO_URL))
        self.write_config({"nanoGPT": "true"})
        self.assertIsNone(on_llm_request(request=request, provider="nanogpt"))
        self.write_config({"nanoGPT": True, "hermes": {"nanoGPT": False}})
        self.assertIsNone(on_llm_request(request=request, provider="nano-gpt"))
        self.assertFalse((self.tmp / "state" / "nanogpt").exists())

        self.write_config({"hermes": {"nanoGPT": True}})
        self.assertIsNone(on_llm_request(request=request, provider="nanogpt", base_url="https://api.nano-gpt.com.evil.example/api/v1"))
        self.assertIsNone(on_llm_request(request=request, provider="custom", base_url=NANO_URL, api_mode="codex_responses"))
        self.assertEqual(self.nano_fetch.calls, 0)
        out = on_llm_request(request=request, provider="custom", base_url=NANO_URL, api_mode="chat_completions")
        self.assertEqual(out["request"]["model"], "model-a")
        self.assertEqual(out["request"]["extra_body"]["provider"], {"only": ["NanoPrimary"], "order": ["NanoPrimary"]})
        self.assertIsNotNone(on_llm_request(request=request, provider="custom", base_url="https://nano-gpt.com/api/v1"))
        self.assertIsNotNone(on_llm_request(request=request, provider="nano-gpt"))

    def test_nanogpt_leaves_explicit_routing_intent_untouched(self):
        self.write_config({"nanoGPT": True})
        requests = [
            chat_request(provider="another"),
            chat_request(provider={"allow_fallbacks": False, "only": ["another"]}),
            chat_request(provider=""),
            chat_request(caching=True, stickyProvider=True),
            chat_request(zdr=True),
            chat_request(models=["other/model"]),
            {**chat_request(), "tools": [{"type": "web_search"}]},
            {**chat_request(), "extra_headers": {"X-pRoViDeR": "another"}},
            {**chat_request(), "extra_headers": {"X-Billing-Mode": "paygo"}},
            {**chat_request(), "model": f"{MODEL}:cerebras"},
        ]
        for request in requests:
            with self.subTest(request=request):
                self.assertIsNone(on_llm_request(request=request, provider="custom", base_url=NANO_URL))
        self.assertEqual(self.nano_fetch.calls, 0)

    def test_nanogpt_applies_native_caps_and_keeps_fallbacks_eligible(self):
        self.write_config({
            "nanoGPT": True,
            "exclude": ["excluded"],
            "request": {"quantizations": ["fp8"], "maxPrice": {"prompt": 0.9}, "allowFallbacks": False},
        })
        self.nano_fetch.endpoints = nano_catalog(
            nano_row("LastResort", 0.0008),
            nano_row("ShortReply", 0.0001, maxOutputTokens=512),
            nano_row("Buffered", 0.0018, effectivePricing={
                "currency": "USD",
                "unit": "per_1k_tokens",
                "effective_price": {"inputPer1kTokens": 0.0004, "outputPer1kTokens": 0.001, "cacheReadInputPer1kTokens": 0.00001},
            }),
            nano_row("NotUSD", 0.0001, effectivePricing={
                "currency": "EUR",
                "unit": "per_1k_tokens",
                "effective_price": {"inputPer1kTokens": 0.0001, "outputPer1kTokens": 0.0001},
            }),
            nano_row("WithoutCache", 0.0001, features={"promptCaching": False, "toolCalling": True}),
            nano_row("WithoutTools", 0.0001, features={"promptCaching": True}),
            nano_row("BelowPrecision", 0.0001, quantization="int4"),
            nano_row("OverCap", 0.0011),
            nano_row("Unavailable", 0.0001, available=False),
            nano_row("UnknownCache", 0.0001, features={"toolCalling": True}),
            nano_row("Unpriced", 0.0001, pricing={"inputPer1kTokens": "0.0001", "outputPer1kTokens": 0.0001}),
            nano_row("Excluded", 0.0001),
        )
        request = {**chat_request(provider={}), "max_completion_tokens": 1024}
        out = on_llm_request(request=request, provider="custom", base_url=NANO_URL)["request"]
        self.assertEqual(out["extra_body"]["provider"], {
            "only": ["Buffered", "LastResort"],
            "order": ["Buffered", "LastResort"],
            "quantizations": ["fp8"],
            "max_price": {"prompt": 0.9},
            "allow_fallbacks": False,
        })
        self.assertEqual(out["extra_body"]["reasoning"], request["extra_body"]["reasoning"])
        self.assertEqual(request["extra_body"]["provider"], {})
        self.assertEqual(self.nano_fetch.urls, ["https://api.nano-gpt.com/api/models/vendor%2Fmodel-a/providers"])

    def test_nanogpt_leaves_unsupported_policy_and_unroutable_catalogs_untouched(self):
        for policy in (
            {"request": {"dataCollection": "deny"}},
            {"request": {"quantizations": ["fp64"]}},
            {"request": {"maxPrice": {"prompt": -1}}},
            {"minUptime": 99},
        ):
            self.write_config({"nanoGPT": True, **policy})
            self.assertIsNone(on_llm_request(request=chat_request(), provider="nanogpt"))
        self.assertEqual(self.nano_fetch.calls, 0)

        self.write_config({"nanoGPT": True})
        self.assertIsNotNone(on_llm_request(request=chat_request(), provider="nanogpt"))
        self.nano_fetch.endpoints = {"canonicalId": MODEL, "supportsProviderSelection": False}
        cheaproute.get_engine("nanogpt").refresh(MODEL)
        self.assertIsNone(on_llm_request(request=chat_request(), provider="nanogpt"))
        self.assertEqual(self.nano_fetch.calls, 2)

        self.nano_fetch.fail = True
        offline = {**chat_request(), "model": "vendor/offline"}
        self.assertIsNone(on_llm_request(request=offline, provider="nanogpt"))
        self.assertIsNone(on_llm_request(request=offline, provider="nanogpt"))
        self.assertEqual(self.nano_fetch.calls, 3)

    def test_nanogpt_does_not_share_snapshot_pins_or_status_with_openrouter(self):
        self.write_config({**CACHE_HEAVY, "nanoGPT": True})
        request = chat_request(session_id="same")
        for provider in ("openrouter", "nanogpt"):
            self.assertIsNotNone(on_llm_request(request=request, provider=provider, session_id="same"))

        state = self.tmp / "state"
        for directory, expected in ((state, "cheap"), (state / "nanogpt", "nanoprimary")):
            self.assertEqual(read_pins(directory)[f"same|{MODEL}"]["provider"], expected)
            self.assertEqual(read_status(directory)["same"]["provider"], expected)
            tags = {row["tag"] for row in read_snapshot(directory)[MODEL]["endpoints"]}
            self.assertEqual("NanoPrimary" in tags, expected == "nanoprimary")

    def test_register_adds_request_middleware(self):
        calls = []

        class Ctx:
            def register_middleware(self, kind, callback):
                calls.append((kind, callback))

        cheaproute.register(Ctx())
        self.assertEqual(calls, [("llm_request", on_llm_request)])


if __name__ == "__main__":
    unittest.main()
