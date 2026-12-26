"""An owed refund the ledger says can never be paid stops being owed.

`db.token_refund` returns False alike for a refund the database refused, for
a spend that has already been given back in full, and for a spend that no
longer exists, and owed_refunds.settle kept the file on every False. So a
refund that committed while its file stayed behind, or one whose account was
deleted, was owed for ever: the backlog the operator is told to watch could
never come back to zero, and every pass asked the database about each stale
file again.

Now a refused refund is checked against the ledger. Everything already given
back, or no such spend for the account: the file is cleared. The spend is
there and not all given back, or the ledger could not be read: the file is
kept, because writing off money a seller is owed on a transient failure is
the one mistake this file must not make.

And one settling pass runs at a time. Boot runs one and the housekeeping
loop's first turn another a moment later, and both worked the same debts at
once. A partial refund's ledger key includes how much of the spend had come
back before it, so a second pass that waited on the first's row lock would
key the same debt differently and pay it again.
"""
from __future__ import annotations

import threading

import pytest

pytest.importorskip("sqlalchemy")

from backend import config, errors  # noqa: E402
from backend.services import owed_refunds  # noqa: E402

PERIOD = "2026-12"


@pytest.fixture
def ledger(dbmod, monkeypatch, tmp_path):
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(owed_refunds, "_DIR", tmp_path / "owed-refunds")
    return dbmod


def _spend(db, uid: str = "u-1", cost: int = 5) -> dict:
    """A paid spend, as tokens.spend hands it to tokens.refund."""
    db.token_credit(uid, 50, ref=f"stripe-{uid}")
    res = db.token_spend(uid, cost, free_quota=0, period=PERIOD,
                         feature="identify")
    assert res and res["ok"] and res["entry_id"]
    return {**res, "user_id": uid}


def _balance(db, uid: str = "u-1") -> int:
    return db.token_status(uid, PERIOD, 0)["purchased"]


def test_a_refund_already_given_back_is_cleared(ledger):
    receipt = _spend(ledger)
    assert ledger.token_refund("u-1", receipt["entry_id"]) is True
    # The refund committed, and its record on the volume stayed behind.
    owed_refunds.owe(receipt)

    assert owed_refunds.settle() == 0, "nothing was paid by this pass"
    assert owed_refunds.pending() == []
    assert _balance(ledger) == 50, "the seller was refunded twice"


def test_a_partial_refund_with_nothing_left_to_give_is_cleared(ledger):
    receipt = _spend(ledger)
    assert ledger.token_refund("u-1", receipt["entry_id"]) is True
    owed_refunds.owe(receipt, units=2)

    owed_refunds.settle()

    assert owed_refunds.pending() == []
    assert _balance(ledger) == 50


def test_a_refund_whose_account_is_gone_is_cleared(ledger):
    from backend import auth

    ledger.create_user("u-1", "gone@example.com",
                       auth.hash_password("a long enough passphrase"))
    receipt = _spend(ledger)
    owed_refunds.owe(receipt)
    assert ledger.delete_user("u-1") is not None  # the ledger goes with it

    owed_refunds.settle()

    assert owed_refunds.pending() == []


def test_a_refund_still_owed_is_paid(ledger):
    receipt = _spend(ledger)
    owed_refunds.owe(receipt)

    assert owed_refunds.settle() == 1
    assert owed_refunds.pending() == []
    assert _balance(ledger) == 50


def test_a_refused_refund_on_a_spend_still_owed_is_kept(ledger, monkeypatch):
    """The ledger says the money has not come back: the write failed."""
    receipt = _spend(ledger)
    owed_refunds.owe(receipt)
    monkeypatch.setattr(ledger, "token_refund", lambda *a, **k: False)

    assert owed_refunds.settle() == 0
    assert len(owed_refunds.pending()) == 1


def test_a_ledger_that_cannot_be_read_keeps_the_debt(ledger, monkeypatch):
    receipt = _spend(ledger)
    owed_refunds.owe(receipt)

    def down(*_a, **_k):
        raise RuntimeError("database unreachable")
    monkeypatch.setattr(ledger, "_get_engine", down)

    assert owed_refunds.settle() == 0
    assert len(owed_refunds.pending()) == 1, "a debt was written off unread"


def test_the_ledger_question_raises_rather_than_guessing(ledger, monkeypatch):
    receipt = _spend(ledger)

    def down(*_a, **_k):
        raise RuntimeError("database unreachable")
    monkeypatch.setattr(ledger, "_get_engine", down)

    with pytest.raises(errors.StorageUnavailable):
        ledger.owed_refund_state("u-1", receipt["entry_id"])


def test_the_ledger_answers_each_case(ledger):
    receipt = _spend(ledger)
    entry = receipt["entry_id"]

    assert ledger.owed_refund_state("u-1", entry) == "payable"
    assert ledger.owed_refund_state("u-2", entry) == "gone", \
        "another account's spend"
    assert ledger.owed_refund_state("u-1", "no-such-entry") == "gone"
    assert ledger.token_refund("u-1", entry, units=2) is True
    assert ledger.owed_refund_state("u-1", entry) == "payable", \
        "a partial refund left three to give back"
    assert ledger.token_refund("u-1", entry) is True
    assert ledger.owed_refund_state("u-1", entry) == "already_settled"


# ------------------------------------------------------ one pass at a time

def test_a_second_settling_pass_stands_down(ledger, monkeypatch):
    receipt = _spend(ledger)
    owed_refunds.owe(receipt, units=2)
    entered, release = threading.Event(), threading.Event()
    calls: list[str] = []
    real = ledger.token_refund

    def slow_refund(uid, entry_id, units=None):
        calls.append(entry_id)
        entered.set()
        assert release.wait(5)
        return real(uid, entry_id, units=units)
    monkeypatch.setattr(ledger, "token_refund", slow_refund)

    first = threading.Thread(target=owed_refunds.settle)
    first.start()
    try:
        assert entered.wait(5)
        assert owed_refunds.settle() == 0  # stood down, at once
    finally:
        release.set()
        first.join(5)

    assert calls == [receipt["entry_id"]], "the debt was worked twice at once"
    assert _balance(ledger) == 47, "a partial refund of 2 was paid twice"
