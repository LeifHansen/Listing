"""Deleting an account leaves nothing behind that still names it.

db.delete_user empties every table keyed to the account and the erasure queue
takes its photos. An audit probe deleted an account and then looked for what
was left, and found the account still named in four places:

- `error_events.user_id`. Kept on purpose, so that the evidence of a bug
  outlives the account that hit it. The evidence is the message and the
  traceback; the link to a person is the id. The id goes, the row stays.
- the eBay deletion notices. Each one kept `ebay_user_id`, eBay's permanent
  id for a person who asked eBay to be forgotten and who almost never used
  this app, for ever. The privacy policy says the record that a deletion
  happened is kept "without the personal details it was about". Once a
  notice is finished the id goes and the digest stays.
- the job records on the volume (DATA_DIR/jobs). They name the account and
  carry its drafted titles, and were pruned only at boot, after a week.
- the owed-refund files on the volume. They name the account and can never
  be paid: the ledger entry they point at went with the account.

Anonymised versus removed: error rows and finished notices are anonymised
(the bug and the fact of the erasure are kept, the person is not); job
records and owed refunds are removed. Finished notices are removed later too
(test_old_deletion_notices_are_pruned).
"""
from __future__ import annotations

import contextlib
import json

import pytest
from sqlalchemy import select

pytest.importorskip("fastapi")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402

from backend import auth, config, main, ratelimit  # noqa: E402
from backend.services import ebay_deletion, jobstore, owed_refunds  # noqa: E402

EMAIL = "leaving@example.com"
PASSPHRASE = "a long walk on a quiet beach"


@pytest.fixture
def volume(monkeypatch, tmp_path):
    """A data root of its own for the job records and the owed refunds. The
    job store is process-wide, so it is cleared on both sides of the test."""
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(owed_refunds, "_DIR", tmp_path / "owed-refunds")
    jobstore.reset()
    yield tmp_path
    jobstore.reset()


def _user(db, uid="u-1", email=EMAIL):
    rec = db.create_user(uid, email, auth.hash_password(PASSPHRASE))
    assert rec not in (None, db.EMAIL_TAKEN)
    return rec["id"]


def _on_the_volume(root) -> str:
    """Everything the job records and owed refunds hold, as one string."""
    return "\n".join(p.read_text() for folder in ("jobs", "owed-refunds")
                     for p in sorted((root / folder).glob("*.json")))


def _leave_traces(uid: str, root) -> None:
    """What a seller's ordinary use leaves on the volume."""
    jobstore.register("job-running", {"phase": "drafting", "done": False,
                                      "_names": ["Blue Le Creuset pot"]},
                      uid=uid)
    jobstore.register("job-finished", {"phase": "done", "done": True,
                                       "_done": [{"id": "l1",
                                                  "title": "Red wool scarf"}]},
                      uid=uid)
    # A record an earlier boot wrote and this process never loaded.
    (root / "jobs").mkdir(parents=True, exist_ok=True)
    (root / "jobs" / "job-older.json").write_text(json.dumps(
        {"id": "job-older", "_uid": uid, "done": True,
         "_names": ["Green glass lamp"]}))
    owed_refunds.owe({"ok": True, "entry_id": "spend-1", "user_id": uid})
    owed_refunds.owe({"ok": True, "entry_id": "spend-2", "user_id": uid},
                     units=2)


def _assert_no_trace(uid: str, root) -> None:
    held = _on_the_volume(root)
    for trace in (uid, "Le Creuset", "Red wool scarf", "Green glass lamp",
                  "spend-1", "spend-2"):
        assert trace not in held, f"{trace!r} is still on the volume"


# ------------------------------------------------------------ error events

def test_an_error_the_seller_hit_keeps_the_bug_and_loses_the_seller(dbmod):
    uid = _user(dbmod)
    other = _user(dbmod, "u-2", "other@example.com")
    assert dbmod.record_error_event(fingerprint="aa11", message="boom",
                                    route="/api/listings", user_id=uid)
    assert dbmod.record_error_event(fingerprint="bb22", message="other",
                                    user_id=other)

    assert dbmod.delete_user(uid) is not None

    rows = {r["fingerprint"]: r for r in dbmod.error_events_list()}
    assert rows["aa11"]["user_id"] == ""
    assert rows["aa11"]["message"] == "boom", "the evidence of the bug went"
    assert rows["bb22"]["user_id"] == other, "someone else's row was touched"


# ------------------------------------------------------------ eBay notices

def _notices(db) -> dict:
    with db.Session(db._get_engine()) as s:
        return {r.notification_id: (r.ebay_user_id, r.payload_digest, r.state)
                for r in s.execute(select(db.DeletionNotice)).scalars()}


def test_a_finished_ebay_notice_forgets_who_it_was_about(dbmod):
    for nid in ("done", "nomatch", "failed"):
        assert dbmod.record_deletion_notice(
            nid, f"ebay-person-{nid}", f"digest-{nid}") == "new"

    dbmod.finish_deletion_notice("done", "done")
    dbmod.finish_deletion_notice("nomatch", "no_match")
    dbmod.finish_deletion_notice("failed", "failed", "bucket unreachable")

    held = _notices(dbmod)
    assert held["done"] == ("", "digest-done", "done")
    assert held["nomatch"] == ("", "digest-nomatch", "no_match")
    # Still owed: the retry has to know whose data to look for.
    assert held["failed"][0] == "ebay-person-failed"


# ------------------------------------------------------- the volume, direct

def test_a_deleted_sellers_job_records_are_removed(volume):
    _leave_traces("u-1", volume)
    jobstore.register("theirs", {"phase": "drafting", "done": False,
                                 "_names": ["Someone else's teapot"]},
                      uid="u-2")

    assert jobstore.forget_user("u-1") == 3

    _assert_no_trace_in_jobs = _on_the_volume(volume)
    assert "Le Creuset" not in _assert_no_trace_in_jobs
    assert "Green glass lamp" not in _assert_no_trace_in_jobs
    assert "Someone else's teapot" in _assert_no_trace_in_jobs
    assert jobstore.snapshot("theirs", "u-2") is not None
    assert jobstore.snapshot("job-running", "u-1") is None


def test_a_job_still_running_is_stopped_and_cannot_write_the_seller_back(volume):
    jobstore.register("job-running", {"phase": "drafting", "done": False},
                      uid="u-1")

    jobstore.forget_user("u-1")

    # The worker stops at its next checkpoint, as it would for Stop...
    assert jobstore.cancel_requested("job-running") is True
    # ...and the item it had in flight still reports in, as workers do.
    jobstore.update("job-running", current=1,
                    items=[{"title": "Blue Le Creuset pot"}],
                    _done=[{"id": "l1", "title": "Blue Le Creuset pot"}])
    jobstore.update("job-running", done=True, phase="done")

    held = _on_the_volume(volume)
    assert "Le Creuset" not in held and "u-1" not in held
    assert jobstore.snapshot("job-running", None) is None, \
        "a forgotten job became readable by anyone holding its id"


def test_refunds_owed_to_a_deleted_account_are_dropped(volume):
    owed_refunds.owe({"ok": True, "entry_id": "spend-1", "user_id": "u-1"})
    owed_refunds.owe({"ok": True, "entry_id": "spend-1", "user_id": "u-1"},
                     units=3)
    owed_refunds.owe({"ok": True, "entry_id": "spend-9", "user_id": "u-2"})

    assert owed_refunds.forget_user("u-1") == 2

    assert [d["entry_id"] for d in owed_refunds.pending()] == ["spend-9"]


def test_forgetting_nobody_forgets_nothing(volume):
    jobstore.register("anon", {"phase": "drafting", "done": False}, uid=None)
    owed_refunds.owe({"ok": True, "entry_id": "spend-0", "user_id": ""})

    assert jobstore.forget_user("") == 0
    assert owed_refunds.forget_user("") == 0
    assert jobstore.snapshot("anon") is not None
    assert len(owed_refunds.pending()) == 1


# ------------------------------------------------------ through the routes

@pytest.fixture
def client(dbmod, monkeypatch, volume):
    monkeypatch.setattr(main, "db", dbmod)
    # The photo pass is the erasure queue's business, tested on its own.
    monkeypatch.setattr(main, "_finish_pending_deletions", lambda *a, **k: {})
    ratelimit.reset()
    c = TestClient(main.app)
    assert c.post("/api/auth/signup", json={
        "email": EMAIL, "password": PASSPHRASE}).status_code < 400
    yield c, dbmod
    ratelimit.reset()


def test_deleting_the_account_leaves_no_trace(client, volume):
    c, db = client
    uid = db.get_user_by_email(EMAIL)["id"]
    _leave_traces(uid, volume)
    assert db.record_error_event(fingerprint="cc33", message="x", user_id=uid)

    res = c.post("/api/account/delete", json={"password": PASSPHRASE})

    assert res.status_code == 200, res.text
    _assert_no_trace(uid, volume)
    rows = {r["fingerprint"]: r for r in db.error_events_list()}
    assert rows["cc33"]["user_id"] == ""


def test_an_ebay_deletion_notice_leaves_no_trace_either(dbmod, volume):
    uid = _user(dbmod)
    dbmod.save_ebay_account(uid, refresh_token="tok",
                            ebay_user_id="EBAY-PERSON-1")
    _leave_traces(uid, volume)

    result = ebay_deletion.purge("EBAY-PERSON-1")

    assert result["state"] == "done"
    _assert_no_trace(uid, volume)


# ------------------------------------------- uploads no listing row names yet

@contextlib.contextmanager
def _upload_owners(db):
    """The upload-owner table package consistency adds (session_owners), in
    its shape. This branch does not have it yet; delete_user reaches it by
    name, so the cascade covers it the moment the merge brings it in.

    A stand-in is taken out of the models again when the test is done. Left
    in db.Base.metadata, it was a table the models declared and no migration
    builds, and every schema-agreement test that ran after it in the same
    process failed (test_the_migrations_and_the_models_agree,
    test_a_new_column_reaches_existing_databases)."""
    from sqlalchemy import Column, DateTime, String, Table

    table = db.Base.metadata.tables.get("session_owners")
    stand_in = table is None
    if stand_in:
        table = Table("session_owners", db.Base.metadata,
                      Column("session_id", String(64), primary_key=True),
                      Column("user_id", String(64), index=True),
                      Column("created_at", DateTime(timezone=True)))
    try:
        table.create(db._get_engine(), checkfirst=True)
        yield table
    finally:
        if stand_in:
            db.Base.metadata.remove(table)


def test_the_stand_in_table_leaves_the_models_as_it_found_them(dbmod):
    before = set(dbmod.Base.metadata.tables)
    with _upload_owners(dbmod):
        pass
    assert set(dbmod.Base.metadata.tables) == before


def test_an_unsaved_upload_is_owed_an_erasure_with_the_account(dbmod):
    """An upload that never became a listing has photos (originals, GPS and
    all) that no listing row names, so the cascade could not find them; the
    orphan sweep took them three hours later at best, and a bucket blip then
    stranded the bucket copy for good."""
    import datetime as dt

    with _upload_owners(dbmod) as owners:
        uid = _user(dbmod)
        other = _user(dbmod, "u-2", "other@example.com")
        dbmod.upsert_listing("saved01", {"title": "A"}, user_id=uid)
        dbmod.upsert_listing("theirs02", {"title": "B"}, user_id=other)
        now = dt.datetime.now(dt.timezone.utc)
        with dbmod._get_engine().begin() as conn:
            conn.execute(owners.insert(), [
                {"session_id": "unsaved01", "user_id": uid, "created_at": now},
                {"session_id": "saved01", "user_id": uid, "created_at": now},
                # Recorded for this account, but a listing row now names it,
                # and that row is someone else's: its photos are theirs.
                {"session_id": "theirs02", "user_id": uid, "created_at": now},
                {"session_id": "theirs01", "user_id": other, "created_at": now},
            ])

        assert dbmod.delete_user(uid) == ["saved01"]

        owed = {r["listing_id"] for r in dbmod.pending_media_purges()}
        assert owed == {"saved01", "unsaved01"}
        with dbmod._get_engine().connect() as conn:
            left = sorted(r.session_id for r in conn.execute(owners.select()))
        assert left == ["theirs01"]


def test_the_ai_record_and_the_publish_record_go_with_the_account(dbmod):
    """Three tables arrived with other packages and keep a row per seller:
    the AI agreements they gave or withdrew, their own AI usage counters
    (keyed by scope "u:<id>", not by a user_id column) and the record of
    each create sent to a marketplace. Each package wrote a way to forget
    them, and delete_user called none of the three. Another seller's rows,
    and the app's own monthly bill, stay."""
    uid = _user(dbmod)
    other = _user(dbmod, "u-2", "other@example.com")
    for who in (uid, other):
        assert dbmod.ai_consent_add(who, "grant", "v1", "r1", ["anthropic"])
        assert dbmod.ai_usage_add(f"u:{who}", "2026-12-21", "text", units=2)["ok"]
        dbmod.upsert_listing(f"l-{who}", {"title": "A"}, user_id=who)
        outcome, _ = dbmod.begin_publish_attempt(
            f"l-{who}", who, "ebay", operation="create", client_key=f"k-{who}")
        assert outcome == "opened"
    assert dbmod.ai_usage_add("app", "2026-12", "anthropic", units=4)["ok"]

    assert dbmod.delete_user(uid) == [f"l-{uid}"]

    assert dbmod.ai_consent_history(uid) == []
    assert dbmod.ai_usage("2026-12-21", scope=f"u:{uid}") == []
    with dbmod._get_engine().connect() as conn:
        left = [r.user_id for r in conn.execute(
            dbmod.PublishAttempt.__table__.select())]
    assert left == [other]
    assert len(dbmod.ai_consent_history(other)) == 1
    assert dbmod.ai_usage("2026-12-21", scope=f"u:{other}") != []
    assert dbmod.ai_usage("2026-12", scope="app") != []


def test_photos_queued_for_erasure_are_owed_until_purged(dbmod):
    """The orphan sweep's hand-off writes through this: once its directory
    is gone, nothing but this row remembers an abandoned upload's bucket
    copy. The media routes ask the same question before serving."""
    assert dbmod.media_purge_pending("abandoned01") is False

    assert dbmod.queue_media_purges(["abandoned01", "abandoned01", ""]) == 1

    assert dbmod.media_purge_pending("abandoned01") is True
    assert [r["listing_id"] for r in dbmod.pending_media_purges()] == [
        "abandoned01"]
    dbmod.finish_media_purge("abandoned01")
    assert dbmod.media_purge_pending("abandoned01") is False


def test_an_unreadable_queue_is_not_read_as_nothing_owed(dbmod, monkeypatch):
    from backend import errors

    dbmod._get_engine()

    def down():
        raise RuntimeError("database unreachable")
    monkeypatch.setattr(dbmod, "_get_engine", down)

    with pytest.raises(errors.StorageUnavailable):
        dbmod.media_purge_pending("abandoned01")
    with pytest.raises(errors.StorageUnavailable):
        dbmod.queue_media_purges(["abandoned01"])
