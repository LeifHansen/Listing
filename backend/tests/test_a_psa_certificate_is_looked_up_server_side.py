"""A PSA certificate is looked up on the server, with the server's token, and
nothing about the token ever leaves it.

The card scanner reads a slab's certification number and asks PSA's public
API for the record behind it (services/cards/psa). That call carries the
production PSA_API_TOKEN, so these pin what it must never do -- send the
token anywhere but api.psacard.com, write it to a log, put it in the health
report -- and what it must do with each answer PSA can give: a record, no
record, a malformed number, an expired token, a rate limit, an outage. Each
of those is an answer the seller is told about in words, and none of them is
ever "matched" except a record.

Every request here goes to a stub (psa._send); the network is closed by
conftest. The live check, run by hand, is scripts/psa_smoke_test.py.
"""
from __future__ import annotations

import logging

import pytest

from backend import config
from backend.services.cards import psa

TOKEN = "test-psa-token-not-a-real-one"

RECORD = {"PSACert": {
    "CertNumber": "12345678", "SpecID": 1234, "SpecNumber": "4321",
    "LabelType": "LighthouseLabel", "Year": "1986", "Brand": "FLEER",
    "Category": "BASKETBALL CARDS", "CardNumber": "57",
    "Subject": "MICHAEL JORDAN", "Variety": "", "GradeDescription": "MINT 9",
    "CardGrade": "MINT 9", "IsPSADNA": False, "IsDualCert": False,
    "TotalPopulation": 8123, "TotalPopulationWithQualifier": 15,
    "PopulationHigher": 315,
}, "IsValidRequest": True, "ServerMessage": "Request successful"}


class Resp:
    def __init__(self, status=200, payload=None, headers=None):
        self.status_code = status
        self._payload = payload
        self.headers = headers or {}

    def json(self):
        if isinstance(self._payload, Exception):
            raise self._payload
        return self._payload


@pytest.fixture()
def psa_stub(monkeypatch):
    """PSA as a list of answers to give, recording every request."""
    psa.reset()
    monkeypatch.setattr(config, "PSA_API_TOKEN", TOKEN)
    monkeypatch.setattr(config, "PSA_DAILY_LIMIT", 100)
    monkeypatch.setattr(config, "PSA_CACHE_HOURS", 24.0)
    monkeypatch.setattr(psa.time, "sleep", lambda _s: None)
    calls: list[dict] = []
    answers: list = []

    def send(url, headers, timeout):
        calls.append({"url": url, "headers": dict(headers), "timeout": timeout})
        answer = answers.pop(0) if answers else Resp(200, RECORD)
        if isinstance(answer, Exception):
            raise answer
        return answer

    monkeypatch.setattr(psa, "_send", send)
    yield calls, answers
    psa.reset()


def test_a_record_comes_back_as_a_match_with_its_population(psa_stub):
    calls, _ = psa_stub
    answer = psa.lookup("12345678")
    assert answer.status == psa.MATCHED and answer.matched
    assert answer.message == "PSA certification record matched."
    assert answer.record["subject"] == "MICHAEL JORDAN"
    assert answer.record["card_grade"] == "MINT 9"
    assert answer.record["spec_id"] == "1234"
    assert answer.population() == 8123 and answer.population_higher() == 315
    assert len(calls) == 1


def test_the_request_goes_to_psas_cert_endpoint_with_the_bearer_token(psa_stub):
    calls, _ = psa_stub
    psa.lookup("Cert #1234 5678")
    (call,) = calls
    assert call["url"] == ("https://api.psacard.com/publicapi/cert/"
                           "GetByCertNumber/12345678")
    assert call["headers"]["Authorization"] == f"Bearer {TOKEN}"
    assert call["timeout"] == config.PSA_TIMEOUT_SECONDS


def test_a_number_that_cannot_be_a_cert_is_never_sent(psa_stub):
    calls, _ = psa_stub
    for bad in ("", "abc", "12", "1234?678", "https://example.com/cert/1"):
        assert psa.lookup(bad).status == psa.INVALID
    assert calls == []


def test_without_a_token_nothing_is_sent_and_the_seller_is_told(psa_stub, monkeypatch):
    calls, _ = psa_stub
    monkeypatch.setattr(config, "PSA_API_TOKEN", "")
    answer = psa.lookup("12345678")
    assert answer.status == psa.NOT_CONFIGURED
    assert "not set up" in answer.message
    assert calls == []


def test_no_record_is_not_found_and_not_a_match(psa_stub):
    calls, answers = psa_stub
    answers.append(Resp(200, {"IsValidRequest": True, "ServerMessage": "No data found"}))
    answer = psa.lookup("87654321")
    assert answer.status == psa.NOT_FOUND and not answer.matched
    assert "no certification record" in answer.message


def test_psa_calling_the_number_invalid_is_invalid(psa_stub):
    _, answers = psa_stub
    answers.append(Resp(200, {"IsValidRequest": False, "ServerMessage": "Invalid CertNo"}))
    assert psa.lookup("87654321").status == psa.INVALID


def test_a_revoked_certificate_is_never_a_match(psa_stub):
    _, answers = psa_stub
    answers.append(Resp(200, {"IsValidRequest": True,
                              "ServerMessage": "This cert has been revoked",
                              "PSACert": RECORD["PSACert"]}))
    answer = psa.lookup("12345678")
    assert answer.status == psa.INVALID
    assert "no longer valid" in answer.message


def test_an_expired_token_pauses_lookups_instead_of_hammering_psa(psa_stub):
    calls, answers = psa_stub
    answers.append(Resp(401, {"Message": "Authorization has been denied"}))
    first = psa.lookup("12345678")
    assert first.status == psa.UNAUTHORIZED
    assert "read from the label" in first.message
    # Paused: the next lookup is answered without asking PSA again.
    second = psa.lookup("23456789")
    assert second.status == psa.UNAUTHORIZED
    assert len(calls) == 1
    health = psa.health()
    assert health["paused"] and health["paused_for"] == psa.UNAUTHORIZED
    assert health["last_failure"]["status"] == 401


def test_a_rate_limit_waits_as_long_as_psa_asks(psa_stub):
    calls, answers = psa_stub
    answers.append(Resp(429, {}, headers={"Retry-After": "120"}))
    assert psa.lookup("12345678").status == psa.RATE_LIMITED
    assert psa.lookup("12345678").status == psa.RATE_LIMITED
    assert len(calls) == 1
    assert psa.health()["paused_for"] == psa.RATE_LIMITED


def test_an_outage_is_retried_once_and_never_remembered(psa_stub):
    calls, answers = psa_stub
    answers.extend([Resp(503), Resp(502)])
    assert psa.lookup("12345678").status == psa.UNAVAILABLE
    assert len(calls) == 2
    # Not cached: PSA is back, and the next lookup asks it.
    assert psa.lookup("12345678").status == psa.MATCHED
    assert len(calls) == 3


def test_a_dropped_connection_is_unavailable_not_an_error(psa_stub):
    calls, answers = psa_stub
    answers.extend([TimeoutError("read timed out"), ConnectionError("reset")])
    assert psa.lookup("12345678").status == psa.UNAVAILABLE
    assert len(calls) == 2


def test_a_record_is_remembered_so_the_budget_is_not_spent_twice(psa_stub):
    calls, _ = psa_stub
    psa.lookup("12345678")
    psa.lookup("12345678")
    psa.lookup("1234-5678")
    assert len(calls) == 1
    assert psa.health()["calls_today"] == 1


def test_the_daily_budget_is_a_hard_stop(psa_stub, monkeypatch):
    calls, _ = psa_stub
    monkeypatch.setattr(config, "PSA_DAILY_LIMIT", 1)
    assert psa.lookup("12345678").status == psa.MATCHED
    assert psa.lookup("23456789").status == psa.RATE_LIMITED
    assert len(calls) == 1


def test_a_garbled_answer_is_unavailable(psa_stub):
    _, answers = psa_stub
    answers.append(Resp(200, ValueError("not json")))
    assert psa.lookup("12345678").status == psa.UNAVAILABLE


def test_the_token_is_in_no_log_no_health_report_and_no_answer(psa_stub, caplog):
    _, answers = psa_stub
    caplog.set_level(logging.DEBUG)
    answers.extend([Resp(200, RECORD), Resp(401, {"Message": TOKEN})])
    first = psa.lookup("12345678")
    psa.reset()
    second = psa.lookup("23456789")
    assert TOKEN not in caplog.text
    assert TOKEN not in repr(psa.health())
    assert TOKEN not in repr(first) and TOKEN not in repr(second)


def test_only_psas_fields_are_kept_from_the_record(psa_stub):
    _, answers = psa_stub
    payload = {"PSACert": {**RECORD["PSACert"], "InternalNote": "x" * 50,
                           "ImageUrl": "https://example.com/i.jpg"},
               "IsValidRequest": True}
    answers.append(Resp(200, payload))
    record = psa.lookup("12345678").record
    assert "InternalNote" not in record and "internalnote" not in record
    assert all(key in psa._FIELDS.values() for key in record)


# --- the operator's smoke check (scripts/psa_cert_smoke.py) ----------------------

def _smoke(monkeypatch, *argv):
    import importlib.util
    import sys
    from pathlib import Path

    path = Path(__file__).resolve().parents[2] / "scripts" / "psa_cert_smoke.py"
    spec = importlib.util.spec_from_file_location("psa_cert_smoke", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    monkeypatch.setattr(sys, "argv", ["psa_cert_smoke.py", *argv])
    return module.main()


def test_the_smoke_check_prints_the_record_and_never_the_token(psa_stub, monkeypatch,
                                                                 capsys, caplog):
    calls, _ = psa_stub
    with caplog.at_level(logging.DEBUG):
        assert _smoke(monkeypatch, "12345678") == 0
    out = capsys.readouterr()
    assert "PSA token configured: yes" in out.out
    assert "cert 12345678: matched" in out.out
    assert "subject: MICHAEL JORDAN" in out.out
    for text in (out.out, out.err, caplog.text):
        assert TOKEN not in text
    assert [c["url"] for c in calls] == [psa.BASE_URL + psa.CERT_PATH + "12345678"]


def test_the_smoke_check_fails_loudly_without_a_token_or_with_a_refused_one(
        psa_stub, monkeypatch, capsys):
    calls, answers = psa_stub
    monkeypatch.setattr(config, "PSA_API_TOKEN", "")
    assert _smoke(monkeypatch, "12345678") == 1
    assert "PSA token configured: no" in capsys.readouterr().out
    assert calls == []
    monkeypatch.setattr(config, "PSA_API_TOKEN", TOKEN)
    answers.append(Resp(401, {}))
    assert _smoke(monkeypatch, "12345678") == 1
    out = capsys.readouterr().out
    assert "unauthorized" in out and TOKEN not in out


def test_the_smoke_check_spends_five_calls_at_most(psa_stub, monkeypatch, capsys):
    calls, _ = psa_stub
    with pytest.raises(SystemExit):
        _smoke(monkeypatch)                       # no cert: argparse refuses
    assert _smoke(monkeypatch, *[str(10000000 + i) for i in range(6)]) == 2
    assert calls == []
