import json
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from cheaproute.config import harness_view  # noqa: E402
from cheaproute.engine import Engine  # noqa: E402

FIXTURE = HERE.parent.parent / "test" / "fixtures" / "parity.json"
MINUTE = 60_000
START = 1_800_000_000_000


def load_fixture():
    return json.loads(FIXTURE.read_text(encoding="utf-8"))


class Clock:
    def __init__(self, start=START):
        self.value = start

    def __call__(self):
        return self.value

    def advance(self, ms):
        self.value += ms


class FakeFetch:
    def __init__(self, endpoints, backend="openrouter"):
        self.endpoints = endpoints
        self.backend = backend
        self.urls = []
        self.calls = 0
        self.fail = False

    def __call__(self, url, timeout):
        self.calls += 1
        self.urls.append(url)
        if self.fail:
            raise RuntimeError("network down")
        if self.backend == "nanogpt":
            return self.endpoints
        return {"data": {"endpoints": self.endpoints}}


def run_sync(task):
    task()


def make_engine(raw, harness="hermes", endpoints=None, directory=None, log=False, backend="openrouter"):
    directory = directory or tempfile.mkdtemp(prefix="cheaproute-py-")
    fetch = FakeFetch(endpoints if endpoints is not None else [], backend)
    clock = Clock()
    config = {**harness_view(raw, harness), "log": log}
    engine = Engine(config, directory=directory, fetch=fetch, now=clock, spawn=run_sync, harness=harness, backend=backend)
    return engine, fetch, clock, directory


def summarize(decision):
    if not decision:
        return None
    return {
        "provider": decision["provider"],
        "order": decision["order"],
        "selected": decision["selected"]["tag"],
        "best": decision["best"]["slug"],
        "pinned": decision["pinned"],
    }


def run_case(case):
    with tempfile.TemporaryDirectory(prefix="cheaproute-py-parity-") as directory:
        engine, fetch, clock, _ = make_engine(
            case["config"], case["harness"], case["catalog"], directory=directory,
            backend=case.get("backend", "openrouter"),
        )
        model = next(step["route"]["model"] for step in case["steps"] if "route" in step)
        results = []
        for step in case["steps"]:
            if "catalog" in step:
                fetch.endpoints = step["catalog"]
            if isinstance(step.get("fail"), bool):
                fetch.fail = step["fail"]
            if step.get("advanceMinutes"):
                clock.advance(step["advanceMinutes"] * MINUTE)
            if step.get("refresh"):
                engine.refresh(model)
            if "route" in step:
                args = step["route"]
                decision = engine.route(
                    model=args.get("model"),
                    provider=args.get("provider"),
                    has_tools=bool(args.get("hasTools", False)),
                    session_id=args.get("sessionID"),
                    parent_session_id=args.get("parentSessionID"),
                    max_output_tokens=args.get("outputBudget"),
                )
                results.append({"result": summarize(decision), "fetchCalls": fetch.calls})
        return results
