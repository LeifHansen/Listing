"""Shared fixtures: an isolated, reloadable config.

config.py has import-time side effects (reads .env, creates DATA_DIR trees,
persists a generated SECRET_KEY), so tests never rely on whatever environment
the module was first imported under. The fixture pins a scratch DATA_DIR,
scrubs every variable under test, reloads config, and resets objstore's
process-wide client/latch state.
"""
from __future__ import annotations

import importlib
import os
import sys
import tempfile
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

# Point DATA_DIR somewhere disposable BEFORE backend.config is first imported:
# importing it creates the data tree and persists a generated SECRET_KEY, and
# without this a bare `pytest` litters the repo (and CI's checkout) with a
# data/ directory and a warning on every run.
os.environ.setdefault("DATA_DIR", tempfile.mkdtemp(prefix="thryft-tests-"))
os.environ.setdefault("SECRET_KEY", "test-secret")
# The orientation pass asks a vision model which way up the ITEM is. Off for
# the suite: a developer's shell may carry a real key, and every photo test
# would otherwise spend it on synthetic squares. The tests of the pass itself
# switch it on and stand in for the model.
os.environ.setdefault("AUTO_ORIENT", "off")
# The identifier's Google backend, off for the suite for the same reason: a
# developer's shell may carry a real GOOGLE_API_KEY, and with one set
# config.identify_provider() reads as "google" — so every identify test would
# route past the Claude stand-in it installed and into a live Gemini call.
# The tests of the Google path set the key themselves, through fresh_config.
for _google_key in ("GOOGLE_API_KEY", "GEMINI_API_KEY", "GOOGLE_AI_API_KEY",
                    "IDENTIFY_PROVIDER"):
    os.environ.pop(_google_key, None)
# The AI gate (services/ai_guard). Most of the suite runs with no database,
# and a server with no database has no accounts, so AI is refused there unless
# AI_WITHOUT_ACCOUNTS (local development) says otherwise: on for the suite, so
# the tests of what the AI routes DO keep running. The gate's own tests turn
# it off. Its other switches are dropped so a developer's shell cannot pause
# AI or change its limits under the suite.
os.environ["AI_WITHOUT_ACCOUNTS"] = "on"
for _ai_key in [k for k in os.environ
                if k in ("AI_ENABLED", "AI_CONSENT_REQUIRED",
                         "AI_MONTHLY_BUDGET_USD", "AI_MAX_WAITING")
                or k.startswith(("AI_LIMIT_", "AI_MAX_CONCURRENCY_",
                                 "REQUEST_MAX_", "UPLOAD_LIMIT_"))]:
    os.environ.pop(_ai_key, None)

from backend import config, objstore  # noqa: E402


_SCRUBBED = (
    "R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY",
    "R2_BUCKET", "R2_PUBLIC_BASE_URL",
    # Billing: these decide whether the paid tier reports itself as ready, so
    # a value inherited from the developer's own environment would make the
    # readiness tests pass or fail for reasons unrelated to the code.
    "TOKENS_ENABLED", "DATABASE_URL", "NEON_PRODUCTION_DATABASE_URL",
    "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET",
    # The near-miss names config.config_warnings() looks for. Scrubbed for the
    # same reason as the canonical ones: inherited from a developer's shell
    # they would make the warning fire (or not) for reasons unrelated to code.
    "STRIPE_API_SECRET_KEY", "STRIPE_API_WEBHOOK_SECRET",
    "ANTHROPIC_API_KEY", "ANTHROPIC_KEY", "API_SECRET_KEY",
    # Which vision backend drafts a listing. Inherited from a developer's
    # shell these would decide it for tests that are about something else.
    "GOOGLE_API_KEY", "GEMINI_API_KEY", "GOOGLE_AI_API_KEY",
    "IDENTIFY_PROVIDER", "GOOGLE_VISION_MODEL",
    # The primary identifier (Google image search in AI Mode): on whenever a
    # SerpApi key is set, so one inherited from a shell would send every
    # draft-chain test off to ask Google first.
    "SERPAPI_KEY", "GOOGLE_AI_MODE",
    # The limited-release eBay scope flag. Inherited from a developer's shell
    # it would decide what EBAY_OAUTH_SCOPES contains, so the scope tests
    # would pass or fail for reasons unrelated to the code.
    "EBAY_MESSAGING_ENABLED",
    # Etsy's seller-app gate: which sellers may reach Etsy's consent screen.
    # Inherited from a developer's shell it would gate (or un-gate) the tests
    # for reasons unrelated to the code.
    "ETSY_COMMERCIAL_ACCESS", "ETSY_ACCESS_TIER", "ETSY_APP_SEATS",
    "ETSY_OWNER_EMAILS", "ETSY_SHARED_SECRET",
    # The launch gate: which marketplaces the app offers at all. Inherited
    # from a developer's shell it would add or remove whole marketplaces from
    # the roster, so the gate's own tests would pass for reasons unrelated to
    # the code.
    "MARKETPLACES_ENABLED",
    # Trading-card sources. A real PSA token or Ximilar key inherited from a
    # developer's shell would send the card tests to the live services --
    # spending the plan's daily calls -- and decide every "not configured"
    # test for reasons unrelated to the code. The near-miss names too.
    "PSA_API_TOKEN", "PSA_TOKEN", "PSA_DAILY_LIMIT", "PSA_TIMEOUT_SECONDS",
    "PSA_CACHE_HOURS", "PSA_MAX_CONCURRENCY",
    "XIMILAR_API_KEY", "XIMILAR_KEY", "XIMILAR_DAILY_LIMIT",
    "XIMILAR_TIMEOUT_SECONDS", "XIMILAR_MAX_CONCURRENCY",
    "CARD_CATALOGS", "CARD_CATALOG_TIMEOUT_SECONDS", "EXPERT_CARDS",
    # Background removal. A real key inherited from a developer's shell would
    # make every "no key" test pass a key to Photoroom, and the monthly cap
    # would move the line the usage tests draw.
    "PHOTOROOM_API_KEY", "BG_REMOVAL_MONTHLY_LIMIT",
    # ...and its spend controls, and which engines may run on the device.
    "PHOTOROOM_ENABLED", "PHOTOROOM_COST_PER_IMAGE",
    "PHOTOROOM_MONTHLY_BUDGET_USD", "PHOTOROOM_MAX_CONCURRENCY",
    "BG_LOCAL_PROVIDERS", "BACKGROUND_REMOVAL_TIMEOUT_MS",
    "BG_WEB_MODEL_URL", "BG_WEB_MODEL_SHA256", "BG_WEB_MODEL_BYTES",
)


@pytest.fixture
def fresh_config(monkeypatch, tmp_path):
    """Reload backend.config under a controlled environment. Returns a
    function tests call with the env they want, e.g.:

        cfg = fresh_config(R2_ACCOUNT_ID="abc", ...)
    """
    # What _reload pins, as it was, so the teardown below can put it back.
    pinned = {name: os.environ.get(name) for name in ("DATA_DIR", "SECRET_KEY")}

    def _reload(**env: str):
        monkeypatch.setenv("DATA_DIR", str(tmp_path / "data"))
        monkeypatch.setenv("SECRET_KEY", "test-secret")
        for name in _SCRUBBED:
            monkeypatch.delenv(name, raising=False)
        for name, value in env.items():
            monkeypatch.setenv(name, value)
        importlib.reload(config)
        _reset_objstore()
        return config

    yield _reload
    # Leave the process the way we found it for any non-reloading test.
    #
    # The scrub has to happen HERE, not be left to monkeypatch. Fixture
    # teardown runs BEFORE the monkeypatch this one used undoes its own
    # setenv, so a bare reload re-read the variables the test had set and
    # baked them into the module for the whole session — `test_config_r2`
    # left R2_ACCOUNT_ID="abc123"/R2_BUCKET="custom" behind, so from then on
    # objstore.enabled() was True and pointed at an endpoint that does not
    # resolve. Nothing noticed while no hot path touched the bucket; the
    # moment one did, a single photo lookup spent seconds in a connection
    # timeout and a test that polls a background job for ten timed out.
    for name in _SCRUBBED:
        monkeypatch.delenv(name, raising=False)
    # DATA_DIR and SECRET_KEY the same way, for the same reason. Reloading
    # with this test's DATA_DIR still set pointed every later test on the
    # worker at this test's tmp_path, and at whatever it left there:
    # test_the_offload_pass_stops_asking_a_failing_bucket's twenty
    # ten-day-old photos were then pushed by the next reclaim pass anyone ran.
    for name, value in pinned.items():
        if value is None:
            monkeypatch.delenv(name, raising=False)
        else:
            monkeypatch.setenv(name, value)
    importlib.reload(config)
    _reset_objstore()


def _reset_objstore() -> None:
    objstore._client = None
    objstore._error = None
    objstore._error_at = 0.0
    objstore._reset_runtime()  # infra: bucket check under way, runtime health


@pytest.fixture
def every_marketplace(monkeypatch):
    """Offer every built marketplace to the app under test.

    Etsy and Depop are withheld from sellers by default — eBay launches on
    its own (config.MARKETPLACES_ENABLED) — but their integrations are still
    in the tree and still have to be tested, which is the whole reason the
    switch is an env var and not a pair of commented-out imports. A test that
    drives one of them THROUGH THE APP (a route, the roster, the inbox
    fan-out) asks for this; one that instantiates EtsyProvider() directly
    never went past the gate and does not need it.

    Patches the function rather than the environment because the variable is
    read once at import: config would have to be reloaded, which would take
    the app's own module graph with it.
    """
    monkeypatch.setattr(config, "marketplaces_enabled",
                        lambda: config.MARKETPLACE_KEYS)
    return config.MARKETPLACE_KEYS


@pytest.fixture
def dbmod(monkeypatch, tmp_path):
    """A fresh db module bound to a scratch SQLite file.

    Shared: the deletion-cascade and notification suites both need a real
    database with real schema, and each carried its own byte-identical copy
    of this until one of them would inevitably drift.
    """
    from backend import config, db

    monkeypatch.setattr(config, "DATABASE_URL", f"sqlite:///{tmp_path/'t.db'}")
    importlib.reload(db)
    monkeypatch.setattr(db.config, "DATABASE_URL", f"sqlite:///{tmp_path/'t.db'}")
    yield db
    # The reloaded module keeps its engine after the URL is restored; close
    # it rather than leave a connection pool on a deleted file for the
    # garbage collector (the suite's "unclosed database" ResourceWarnings).
    if db._engine is not None:
        db._engine.dispose()
    db._engine = None
    db._initialized = False


@pytest.fixture(autouse=True)
def _fresh_traffic_report():
    """The eBay traffic report's hour-long cache and its spent-allowance
    latch are process state that must outlive a request in production and
    must NOT outlive a test: one test's report (or its 429) would otherwise
    be the next test's answer. Every test starts with neither."""
    try:
        from backend.services import metrics
    except Exception:  # noqa: BLE001 - the light job lacks its deps
        yield
        return
    metrics._TRAFFIC_CACHE.clear()
    metrics._traffic_quota_spent_until = 0.0
    yield
    metrics._TRAFFIC_CACHE.clear()
    metrics._traffic_quota_spent_until = 0.0


@pytest.fixture(autouse=True)
def _drain_error_queue():
    """Start every test with an empty error queue.

    Importing backend.main installs the capture handler process-wide, so from
    then on EVERY log.warning in the suite — including ones a test deliberately
    provokes — leaves a payload queued. Without this, a test that asserts on
    what was recorded sees the previous test's failures too, and which ones
    depends on collection order.
    """
    from backend.services import errorlog

    while True:
        try:
            errorlog._queue.get_nowait()
        except Exception:  # noqa: BLE001 - Empty, or the queue is not in use
            break
    yield


@pytest.fixture(autouse=True)
def _ai_consent_on_file(request, monkeypatch):
    """Every account a test makes counts as having agreed to AI, unless the
    test is about the agreement itself (@pytest.mark.real_ai_consent).

    How: services/ai_consent answers an account with NO consent events of its
    own as one that granted the current version (its _PRESUME_CONSENT seam,
    set here and nowhere else). An account's own events always win, so a
    test that revokes sees the revoke. Login, the pause and the limits are
    NOT presumed: they are real in every test.

    Also starts each test with the gate's counters empty. The per-address AI
    limits key on the caller's address, and every TestClient request comes
    from the same one ("testclient"), so without this the suite as a whole
    would run into the limits a single seller never meets. Only the keys the
    gate itself used are forgotten (ratelimit's other buckets are left as
    they are), together with its spend and slot bookkeeping."""
    try:
        from backend.services import ai_consent, ai_guard
    except Exception:  # noqa: BLE001 - the image-only CI job lacks the web stack
        yield
        return
    if not request.node.get_closest_marker("real_ai_consent"):
        monkeypatch.setattr(ai_consent, "_PRESUME_CONSENT", True)
    monkeypatch.setattr(ai_guard, "_TEST_KEYS", set())
    ai_guard.reset()
    yield
    ai_guard.reset()


# --- no test may talk to the internet ---------------------------------------
#
# Three tests in test_ebay_error_240.py were making REAL HTTPS requests to
# https://api.sandbox.ebay.com/sell/account/v1/privilege on every run, with the
# literal token "tok". They inject the payments lookup and stop there, and
# `publish_block_issues` asks a second API (selling privileges) that they left
# un-injected; `fetch_privileges` swallows its own failure, so the tests passed
# while the branch they exist to cover never ran.
#
# The cost is not only slowness. A suite that reaches a third party depends on
# the network to be correct, sends unauthenticated requests to somebody else's
# service from CI on every push, and — the part that matters here — reports a
# green result for a code path it never executed. That is the same failure as
# the four flaky safety tests this branch already fixed, one layer down.
#
# httpx.HTTPTransport is where a request stops being a mock. Sockets are the
# wrong layer: with HTTPS_PROXY set every request connects to 127.0.0.1, so a
# socket guard sees nothing. Starlette's TestClient uses its own ASGI transport
# and never reaches this one, so in-process API tests are unaffected.
#
# Imported here rather than at the top of the file because the `cutout` CI job
# installs pytest, Pillow, python-dotenv and pydantic and nothing else (see
# gates.yml): a hard import would break the
# image suite at COLLECTION, which is a worse failure than the one this
# prevents. Without httpx there is nothing that could make a request anyway.
try:
    import httpx
except ImportError:  # pragma: no cover - the image-only CI job
    httpx = None


def _refuse_outbound(self, request):
    raise AssertionError(
        f"a test made a real network request: {request.method} {request.url}\n"
        "Stub the client (monkeypatch httpx.post/get on the module under "
        "test) or inject the lookup. If a test genuinely needs the network, "
        "mark it @pytest.mark.allow_network — and say why.")


@pytest.fixture(autouse=True)
def _no_network(request, monkeypatch):
    if httpx is None or request.node.get_closest_marker("allow_network"):
        return
    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", _refuse_outbound)


def pytest_configure(config):
    config.addinivalue_line(
        "markers",
        "allow_network: this test really does need the internet (say why)")
    config.addinivalue_line(
        "markers",
        "real_ai_consent: accounts in this test have not agreed to AI until "
        "the test records it (see _ai_consent_on_file)")
