"""The operator's diagnostics say whether AI runs, why not, and what it has
cost this month (audit AI-06).

With the switch, the budget and the metering in place, the operator needs one
place to read them: /api/admin/diagnostics carries an "ai" block with the
operator's switch, whether the budget has paused AI, this month's provider
calls and estimated cost, the calls in flight, and the agreement version
sellers are being asked for. Counts only, nothing about any seller.
"""
from __future__ import annotations

import pytest

pytest.importorskip("fastapi")
# backend.main imports Pillow and the Anthropic SDK at load; the lint job
# installs neither, and the full suite (smoke) runs this file with both.
pytest.importorskip("PIL")
pytest.importorskip("anthropic")

from fastapi.testclient import TestClient  # noqa: E402

from backend import config, main  # noqa: E402
from backend.services import ai_consent, ai_guard  # noqa: E402

TOKEN = "an-operator-token-for-tests-only"


@pytest.fixture()
def diagnostics(dbmod, monkeypatch):
    monkeypatch.setattr(config, "ADMIN_TOKEN", TOKEN)

    def read() -> dict:
        r = TestClient(main.app).get("/api/admin/diagnostics",
                                     headers={"x-admin-token": TOKEN})
        assert r.status_code == 200, r.text
        return r.json()["ai"]

    return read


def test_it_reports_the_months_calls_and_cost(diagnostics, monkeypatch):
    monkeypatch.setattr(config, "anthropic_ready", lambda: True)
    monkeypatch.setattr(config, "AI_MONTHLY_BUDGET_USD", 50.0)
    ai_guard.record("anthropic", input_tokens=1000, output_tokens=500)
    ai_guard.record("anthropic", input_tokens=1000, output_tokens=500)
    ai_guard.record("serpapi", searches=1)

    ai = diagnostics()

    assert ai["enabled"] is True and ai["paused"] is None
    assert ai["providers"] == {
        "anthropic": {"calls": 2, "cost_usd": 0.021},
        "serpapi": {"calls": 1, "cost_usd": 0.015}}
    assert ai["spend_usd"] == pytest.approx(0.036)
    assert ai["budget_usd"] == 50.0
    assert ai["consent_version"] == ai_consent.version()
    assert ai["recipients"] == ["anthropic"]
    assert ai["in_flight"] == {"anthropic": 0, "gemini": 0, "serpapi": 0}


def test_it_says_which_switch_stopped_ai(diagnostics, monkeypatch):
    monkeypatch.setattr(config, "AI_MONTHLY_BUDGET_USD", 0.01)
    ai_guard.record("anthropic", input_tokens=10_000)        # $0.03
    assert diagnostics()["paused"] == "budget"

    monkeypatch.setattr(config, "AI_ENABLED", False)
    ai = diagnostics()
    assert ai["enabled"] is False and ai["paused"] == "operator"


def test_it_is_not_served_without_the_operators_token(dbmod):
    r = TestClient(main.app).get("/api/admin/diagnostics")
    assert r.status_code == 401
