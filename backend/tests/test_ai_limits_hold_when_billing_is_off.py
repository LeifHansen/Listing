"""How much AI one seller, one address and the whole app may use does not
depend on billing (audit AI-05, AI-06).

Before, the only brake on AI was the token charge, and with TOKENS_ENABLED
off -- the shipped default -- there was none: no per-seller or per-address
limit, no daily one, no switch to stop AI in an emergency, no monthly
budget, no count of what was spent, and no ceiling on calls in flight. What
holds now, with billing off throughout:

  * per seller per 15 minutes, per seller per day, per address per 15
    minutes, for each kind of work (config.AI_LIMITS), answered 429
    {"code": "ai_rate_limited"} with a Retry-After the app can read;
  * the operator's switch (AI_ENABLED) and the monthly budget pause AI for
    everyone, 503 {"code": "ai_paused"}, and leave uploading alone;
  * every provider call is metered into ai_usage, which is what the budget
    is checked against;
  * calls in flight are capped per provider; past the cap a request waits a
    little and is then answered 429 with when to try again.
"""
from __future__ import annotations

from datetime import datetime, timezone
from io import BytesIO
from types import SimpleNamespace

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")

from fastapi.testclient import TestClient  # noqa: E402

from backend import config, main, storage  # noqa: E402
from backend.services import ai_guard, claude_ai, tokens  # noqa: E402

# The real refine, for the one test that lets the provider wrapper run.
_real_refine = claude_ai.refine


@pytest.fixture()
def app(dbmod, monkeypatch):
    """The real app on a scratch database with Claude configured and stood
    in for; billing off. `calls` is every prompt that reached the AI."""
    monkeypatch.setattr(main, "db", dbmod)
    monkeypatch.setattr(config, "anthropic_ready", lambda: True)
    monkeypatch.setattr(main.objstore, "enabled", lambda: False)
    assert not tokens.enabled()
    calls: list[str] = []

    def refine(listing, prompt):
        calls.append(prompt)
        return listing

    monkeypatch.setattr(claude_ai, "refine", refine)
    return TestClient(main.app), dbmod, calls


def _sign_up(client, email: str) -> str:
    r = client.post("/api/auth/signup",
                    json={"email": email, "password": "a-long-passphrase"})
    assert r.status_code < 400, r.text
    return email


def _refine(client):
    return client.post("/api/refine", json={
        "session_id": storage.new_session_id(),
        "listing": {"title": "Blue mug"}, "prompt": "make it shorter"})


def _limit(monkeypatch, cls: str, per_15: int, per_day: int, per_address: int):
    monkeypatch.setitem(config.AI_LIMITS, cls, (per_15, per_day, per_address))


def _rate_limited(r) -> int:
    assert r.status_code == 429, r.text
    body = r.json()
    assert body["code"] == "ai_rate_limited"
    assert isinstance(body["detail"], str) and body["detail"]
    wait = int(r.headers["retry-after"])
    assert wait > 0 and body["retry_after"] == wait
    return wait


def _jpeg() -> bytes:
    from PIL import Image
    buf = BytesIO()
    Image.new("RGB", (320, 240), (10, 120, 200)).save(buf, "JPEG")
    return buf.getvalue()


def _plain_upload(client):
    return client.post("/api/upload", data={"remove_bg": "false"},
                       files=[("files", ("a.jpg", _jpeg(), "image/jpeg"))])


def test_a_seller_past_the_limit_is_told_when_to_come_back(app, monkeypatch):
    client, _db, calls = app
    _limit(monkeypatch, "text", 2, 100, 100)
    _sign_up(client, "busy@example.com")

    assert [_refine(client).status_code for _ in range(2)] == [200, 200]
    wait = _rate_limited(_refine(client))

    assert wait <= 15 * 60
    assert len(calls) == 2          # the refused one reached no AI


def test_one_address_cannot_spread_the_work_over_accounts(app, monkeypatch):
    client, _db, calls = app
    _limit(monkeypatch, "text", 100, 100, 2)
    _sign_up(client, "first@example.com")
    assert [_refine(client).status_code for _ in range(2)] == [200, 200]

    _sign_up(client, "second@example.com")
    _rate_limited(_refine(client))
    assert len(calls) == 2


def test_the_daily_limit_is_counted_in_the_database(app, monkeypatch):
    client, dbmod, calls = app
    _limit(monkeypatch, "text", 100, 2, 100)
    _sign_up(client, "daily@example.com")
    uid = dbmod.get_user_by_email("daily@example.com")["id"]

    assert [_refine(client).status_code for _ in range(2)] == [200, 200]
    r = _refine(client)
    wait = _rate_limited(r)

    assert "today" in r.json()["detail"]
    assert wait <= 24 * 60 * 60
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    assert dbmod.ai_usage(today, f"u:{uid}") == [
        {"kind": "text", "units": 2, "micros": 0}]
    assert len(calls) == 2


def test_the_operators_switch_pauses_ai_and_nothing_else(app, monkeypatch):
    client, _db, calls = app
    _sign_up(client, "paused@example.com")
    monkeypatch.setattr(config, "AI_ENABLED", False)

    r = _refine(client)
    assert r.status_code == 503
    assert r.json()["code"] == "ai_paused"
    assert "paused" in r.json()["detail"]
    assert calls == []
    # A provider call already on its way is stopped at the door too.
    with pytest.raises(ai_guard.Refused) as refused:
        with ai_guard.call("anthropic"):
            pass
    assert refused.value.code == "ai_paused"
    # Uploading goes on.
    assert _plain_upload(client).status_code == 200


def test_reaching_the_monthly_budget_pauses_ai_until_the_month_turns(
        app, monkeypatch):
    client, _db, calls = app
    _sign_up(client, "budget@example.com")
    monkeypatch.setattr(config, "AI_MONTHLY_BUDGET_USD", 0.01)
    assert _refine(client).status_code == 200

    ai_guard.record("anthropic", input_tokens=2000, output_tokens=400)  # $0.012

    r = _refine(client)
    assert r.status_code == 503
    assert r.json()["code"] == "ai_paused"
    assert "next month" in r.json()["detail"]
    assert calls == ["make it shorter"]
    assert _plain_upload(client).status_code == 200


def test_every_provider_call_is_metered(app):
    _client, dbmod, _calls = app
    resp = SimpleNamespace(usage=SimpleNamespace(
        input_tokens=1000, output_tokens=500,
        cache_creation_input_tokens=0, cache_read_input_tokens=0))
    inner = SimpleNamespace(create=lambda **kw: resp)

    out = claude_ai._Guarded(SimpleNamespace(messages=inner)).messages.create(
        model="any", max_tokens=10, messages=[])

    assert out is resp
    month = datetime.now(timezone.utc).strftime("%Y-%m")
    # $3 and $15 per million tokens: 1000 in and 500 out is $0.0105.
    assert dbmod.ai_usage(month, "app") == [
        {"kind": "anthropic", "units": 1, "micros": 10_500}]
    ai_guard.record_gemini({"usageMetadata": {"promptTokenCount": 800,
                                              "candidatesTokenCount": 100,
                                              "thoughtsTokenCount": 100}})
    ai_guard.record("serpapi", searches=1)
    assert {r["kind"]: r["micros"] for r in dbmod.ai_usage(month, "app")} == {
        "anthropic": 10_500, "gemini": 3_000, "serpapi": 15_000}
    assert ai_guard.spend_micros() == 28_500


def test_a_busy_provider_is_a_429_with_when_to_try_again(app, monkeypatch):
    """Every slot taken: the request waits AI_BUSY_WAIT_SECONDS for one, then
    the refusal the provider wrapper raised comes back through the route's
    own error handling with its code and Retry-After intact."""
    client, _db, _calls = app
    monkeypatch.setattr(config, "AI_MAX_CONCURRENCY_ANTHROPIC", 1)
    monkeypatch.setattr(config, "AI_BUSY_WAIT_SECONDS", 0.0)
    asked: list[dict] = []
    monkeypatch.setattr(claude_ai, "_CLIENT", SimpleNamespace(
        messages=SimpleNamespace(create=lambda **kw: asked.append(kw))))
    monkeypatch.setattr(claude_ai, "refine", _real_refine)
    _sign_up(client, "queued@example.com")

    with ai_guard.call("anthropic"):        # someone else's call in flight
        r = _refine(client)

    wait = _rate_limited(r)
    assert wait == 15
    assert asked == []


def test_the_app_can_read_when_to_come_back(app):
    client, _db, _calls = app
    r = client.get("/api/ai-consent",
                   headers={"Origin": "capacitor://localhost"})
    exposed = [h.strip().lower() for h in
               r.headers.get("access-control-expose-headers", "").split(",")]
    assert "retry-after" in exposed
