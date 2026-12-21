"""Nothing of a seller's goes to an AI provider until they have agreed, on
the server, to the list of who receives it -- and never for a caller who is
not signed in, whatever billing says.

What this replaces (audit AI-02, AI-04, NL-12): the agreement lived in one
localStorage key on one device, unversioned, never revocable and never seen
by the server, and the only thing standing between an anonymous caller and a
paid AI call was the token charge, which is a no-op whenever TOKENS_ENABLED
is off. An anonymous /api/refine with billing off was simply run.

What has to hold now (BACKEND section 4 is the contract):

  * anonymous -> 401 {"code": "login_required"}, billing on or off;
  * signed in, no current agreement -> 428 {"code": "ai_consent_required",
    "consent": {"version", "recipients"}}, with a `detail` an app that
    predates the codes can show as it is;
  * the agreement is recorded with the version the dialog showed; a version
    that is no longer current is refused (409) with the new list, so the
    seller agrees to what will actually happen;
  * the version is derived from the providers this server sends to: adding
    one asks everyone again, removing one asks nobody;
  * withdrawing stops it, and every answer is kept (append-only);
  * a record that cannot be read is a refusal, never a pass;
  * the rollout switch (AI_CONSENT_REQUIRED) lets installed apps that do not
    ask yet keep drafting, but never lets an anonymous caller in.
"""
from __future__ import annotations

import re

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")

from fastapi.testclient import TestClient  # noqa: E402

from backend import config, main, ratelimit, storage  # noqa: E402
from backend.services import ai_consent, ai_guard, claude_ai  # noqa: E402

pytestmark = pytest.mark.real_ai_consent


@pytest.fixture()
def app(dbmod, monkeypatch):
    """The real app on a scratch database, Claude configured and stood in
    for. `calls` is every prompt that reached the stand-in."""
    monkeypatch.setattr(main, "db", dbmod)
    monkeypatch.setattr(config, "anthropic_ready", lambda: True)
    ratelimit.reset()
    calls: list[str] = []

    def refine(listing, prompt):
        calls.append(prompt)
        return listing

    monkeypatch.setattr(claude_ai, "refine", refine)
    return TestClient(main.app), dbmod, calls


def _sign_up(client, email: str = "seller@example.com") -> None:
    r = client.post("/api/auth/signup",
                    json={"email": email, "password": "a-long-passphrase"})
    assert r.status_code < 400, r.text


def _refine(client):
    return client.post("/api/refine", json={
        "session_id": storage.new_session_id(),
        "listing": {"title": "Blue mug"}, "prompt": "make it shorter"})


def _agree(client, version: str | None = None, **extra):
    if version is None:
        version = client.get("/api/ai-consent").json()["version"]
    return client.post("/api/ai-consent", json={"version": version, **extra})


def test_an_anonymous_caller_is_sent_to_log_in_with_billing_off(app):
    client, _db, calls = app
    from backend.services import tokens
    assert not tokens.enabled()

    r = _refine(client)

    assert r.status_code == 401
    assert r.json()["code"] == "login_required"
    assert isinstance(r.json()["detail"], str) and r.json()["detail"]
    assert calls == []


def test_a_seller_who_has_not_agreed_is_asked_first(app):
    client, _db, calls = app
    _sign_up(client)

    r = _refine(client)

    assert r.status_code == 428
    body = r.json()
    assert body["code"] == "ai_consent_required"
    assert body["consent"]["version"] == ai_consent.version()
    assert [p["key"] for p in body["consent"]["recipients"]] == ["anthropic"]
    # An app built before the codes shows `detail` and nothing else.
    assert "Account settings" in body["detail"]
    assert calls == []


def test_agreeing_to_the_list_shown_lets_the_ai_run_and_is_recorded(app):
    client, dbmod, calls = app
    _sign_up(client)

    r = _agree(client, platform="ios", build="1.4.2")
    assert r.status_code == 200, r.text
    assert r.json()["granted"] is True

    assert _refine(client).status_code == 200
    assert calls == ["make it shorter"]

    uid = dbmod.get_user_by_email("seller@example.com")["id"]
    [event] = dbmod.ai_consent_history(uid)
    assert event["action"] == "grant"
    assert event["version"] == ai_consent.version()
    assert event["recipients"] == ["anthropic"]
    assert (event["platform"], event["build"]) == ("ios", "1.4.2")


def test_agreeing_twice_records_it_once(app):
    client, dbmod, _calls = app
    _sign_up(client)
    assert _agree(client).status_code == 200
    assert _agree(client).status_code == 200
    uid = dbmod.get_user_by_email("seller@example.com")["id"]
    assert len(dbmod.ai_consent_history(uid)) == 1


def test_an_agreement_to_a_list_that_changed_is_refused_with_the_new_list(app):
    client, dbmod, calls = app
    _sign_up(client)

    r = _agree(client, version="2020-01.000000000000")

    assert r.status_code == 409
    assert r.json()["code"] == "ai_consent_version_changed"
    assert r.json()["consent"]["version"] == ai_consent.version()
    uid = dbmod.get_user_by_email("seller@example.com")["id"]
    assert dbmod.ai_consent_history(uid) == []
    assert _refine(client).status_code == 428
    assert calls == []


def test_withdrawing_stops_the_ai_and_every_answer_is_kept(app):
    client, dbmod, calls = app
    _sign_up(client)
    assert _agree(client).status_code == 200
    assert _refine(client).status_code == 200

    r = client.post("/api/ai-consent/revoke", json={"platform": "android"})
    assert r.status_code == 200
    assert r.json()["granted"] is False and r.json()["revoked_at"]

    assert _refine(client).status_code == 428
    assert len(calls) == 1

    assert _agree(client).status_code == 200
    assert _refine(client).status_code == 200
    uid = dbmod.get_user_by_email("seller@example.com")["id"]
    assert [e["action"] for e in dbmod.ai_consent_history(uid)] == [
        "grant", "revoke", "grant"]


def test_a_new_recipient_asks_again_and_a_removed_one_does_not(app, monkeypatch):
    client, _db, calls = app
    _sign_up(client)
    assert _agree(client).status_code == 200

    # The operator adds a SerpApi key: Google Search now sees the photos.
    monkeypatch.setattr(config, "serpapi_ready", lambda: True)
    r = _refine(client)
    assert r.status_code == 428
    assert "serpapi_google" in [p["key"] for p in r.json()["consent"]["recipients"]]
    status = client.get("/api/ai-consent").json()
    assert status["granted"] is False and status["stale"] is True

    assert _agree(client).status_code == 200
    assert _refine(client).status_code == 200

    # ...and takes it away again. Fewer recipients is not a new question.
    monkeypatch.setattr(config, "serpapi_ready", lambda: False)
    assert _refine(client).status_code == 200
    assert len(calls) == 2


def test_the_rollout_switch_lets_installed_apps_draft_but_never_anonymously(
        app, monkeypatch):
    client, _db, calls = app
    monkeypatch.setattr(config, "AI_CONSENT_REQUIRED", False)

    assert _refine(client).status_code == 401
    _sign_up(client)
    assert _refine(client).status_code == 200
    assert len(calls) == 1


def test_a_record_that_cannot_be_read_is_a_refusal(app, monkeypatch):
    client, dbmod, calls = app
    _sign_up(client)
    assert _agree(client).status_code == 200
    monkeypatch.setattr(dbmod, "ai_consent_latest",
                        lambda user_id: dbmod.UNAVAILABLE)

    r = _refine(client)

    assert r.status_code == 503
    assert calls == []


def test_the_dialog_can_be_shown_before_signing_in(app):
    client, _db, _calls = app

    status = client.get("/api/ai-consent").json()

    assert status["needs_login"] is True and status["granted"] is False
    assert status["version"].startswith(ai_consent.POLICY_REV + ".")
    [anthropic] = status["recipients"]
    assert anthropic["name"] and anthropic["receives"]
    assert status["required"] is True


def test_changing_the_answer_needs_a_login(app):
    client, _db, _calls = app
    for path in ("/api/ai-consent", "/api/ai-consent/revoke"):
        r = client.post(path, json={"version": ai_consent.version()})
        assert r.status_code == 401
        assert r.json()["code"] == "login_required"


def test_the_record_goes_with_the_account(app):
    client, dbmod, _calls = app
    _sign_up(client)
    assert _agree(client).status_code == 200
    uid = dbmod.get_user_by_email("seller@example.com")["id"]
    assert dbmod.ai_usage_add(f"u:{uid}", "2026-12-21", "text", units=3)["ok"]

    assert dbmod.ai_forget_account(uid) is True

    assert dbmod.ai_consent_history(uid) == []
    assert dbmod.ai_consent_latest(uid) is None
    assert dbmod.ai_usage("2026-12-21", scope=f"u:{uid}") == []


def test_a_server_without_accounts_runs_no_ai_unless_told_to(monkeypatch):
    """No database: nobody can sign in, so nobody may use AI -- except on a
    developer's own machine that says so, and never in production."""
    monkeypatch.setattr(config, "anthropic_ready", lambda: True)
    monkeypatch.setattr(claude_ai, "refine", lambda listing, prompt: listing)
    client = TestClient(main.app)

    monkeypatch.setattr(config, "AI_WITHOUT_ACCOUNTS", False)
    r = _refine(client)
    assert r.status_code == 503 and r.json()["code"] == "ai_paused"

    monkeypatch.setattr(config, "AI_WITHOUT_ACCOUNTS", True)
    assert _refine(client).status_code == 200

    monkeypatch.setattr(config, "IS_PRODUCTION", True)
    assert _refine(client).status_code == 503


def test_no_refusal_names_a_setting(app, monkeypatch):
    """A seller cannot act on an environment variable's name."""
    client, _db, _calls = app
    seen = [_refine(client).json()]                         # 401
    _sign_up(client)
    seen.append(_refine(client).json())                     # 428
    monkeypatch.setattr(config, "AI_ENABLED", False)
    seen.append(_refine(client).json())                     # 503
    for body in seen:
        assert not re.search(r"\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b", body["detail"]), body
        assert body["code"] in (ai_guard.LOGIN_REQUIRED,
                                ai_guard.CONSENT_REQUIRED, ai_guard.PAUSED)
