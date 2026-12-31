"""An upload belongs to whoever made it from the moment its id exists.

A session id is minted by an upload, but the listing row that records its
owner is only written when the identify job ends -- or never, while the job
waits for the seller's notes. Until then every session-scoped route's owner
check passed for anyone holding the id: a stranger with a leaked id could
save a listing into it first, and the row became theirs.

The owner is now recorded when the id is put to work (`session_owners`), and
the owner check consults it whenever there is no listing row yet. Logged-out
uploads record nothing, so the logged-out flows keep working.
"""
from __future__ import annotations

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")

from fastapi.testclient import TestClient  # noqa: E402

from backend import main, ratelimit, storage  # noqa: E402
from backend.models import Listing  # noqa: E402


def _signup(client: TestClient, email: str) -> str:
    r = client.post("/api/auth/signup",
                    json={"email": email, "password": "a-long-passphrase"})
    assert r.status_code < 400, r.text
    return r.json().get("token") or ""


@pytest.fixture()
def two(dbmod, monkeypatch, tmp_path):
    monkeypatch.setattr(main, "db", dbmod)
    monkeypatch.setattr(main.config, "SESSIONS_DIR", tmp_path / "sessions")
    ratelimit.reset()
    # The photo job is not what this is about: it does nothing.
    monkeypatch.setattr(main, "_run_upload_more_job", lambda *a, **k: None)
    alice = TestClient(main.app, raise_server_exceptions=False)
    bob = TestClient(main.app, raise_server_exceptions=False)
    _signup(alice, "alice@example.com")
    _signup(bob, "bob@example.com")
    nobody = TestClient(main.app, raise_server_exceptions=False)
    ids = {"alice": dbmod.get_user_by_email("alice@example.com")["id"],
           "bob": dbmod.get_user_by_email("bob@example.com")["id"]}
    return {"alice": alice, "bob": bob, "nobody": nobody, "db": dbmod,
            "ids": ids, "mp": monkeypatch}


def _save(client, sid, **over):
    doc = Listing(title="Brass lamp", price=30.0).model_dump()
    doc.update(over)
    return client.post(f"/api/save/{sid}", json=doc)


def _add_photo(client, sid):
    return client.post(f"/api/upload-more/{sid}",
                       files=[("files", ("a.jpg", b"\xff\xd8\xff\xe0jpeg", "image/jpeg"))])


def test_adding_photos_before_the_first_row_makes_the_id_the_sellers(two):
    """The finding, through a route: Alice is working on an id with no row
    yet. Bob, holding the id, used to be able to save into it first."""
    sid = storage.new_session_id()
    assert _add_photo(two["alice"], sid).status_code == 200

    r = _save(two["bob"], sid, title="Bob's now")

    assert r.status_code == 404, r.text
    assert two["db"].get_listing(sid) is None
    r = _save(two["alice"], sid)
    assert r.status_code == 200, r.text
    assert two["db"].get_listing(sid)["user_id"] == two["ids"]["alice"]


def test_an_id_recorded_for_one_seller_is_closed_to_everyone_else(two):
    sid = storage.new_session_id()
    assert two["db"].record_session_owner(sid, two["ids"]["alice"])

    assert _save(two["bob"], sid).status_code == 404
    assert _add_photo(two["bob"], sid).status_code == 404
    assert _save(two["nobody"], sid).status_code == 404
    assert two["db"].get_listing(sid) is None
    assert _save(two["alice"], sid).status_code == 200


def test_an_id_nobody_recorded_still_serves_a_logged_out_flow(two):
    """The pin for the logged-out flows: nothing recorded, nothing refused."""
    sid = storage.new_session_id()
    assert _save(two["nobody"], sid).status_code == 200


def test_the_row_decides_once_there_is_one(two):
    sid = storage.new_session_id()
    assert two["db"].record_session_owner(sid, two["ids"]["alice"])
    assert _save(two["alice"], sid).status_code == 200

    assert _save(two["bob"], sid).status_code == 404
    assert _save(two["alice"], sid, title="Brass lamp, again").status_code == 200


def test_an_id_is_never_recorded_away_from_its_owner(two):
    sid = storage.new_session_id()
    db = two["db"]
    assert db.record_session_owner(sid, two["ids"]["alice"]) is True
    assert db.record_session_owner(sid, two["ids"]["bob"]) is False
    assert db.session_owner(sid) == two["ids"]["alice"]
    assert db.record_session_owner(sid, None) is False


def test_an_owner_that_cannot_be_read_fails_closed(two):
    sid = storage.new_session_id()
    db = two["db"]
    two["mp"].setattr(db, "session_owner", lambda _sid: db.UNAVAILABLE)

    r = _save(two["alice"], sid)

    assert r.status_code == 503, r.text
    assert db.get_listing(sid) is None


def test_deleting_an_account_can_forget_its_ids(two):
    sid = storage.new_session_id()
    db = two["db"]
    assert db.record_session_owner(sid, two["ids"]["alice"])
    assert db.forget_session_owners(two["ids"]["alice"]) == 1
    assert db.session_owner(sid) is None


# What each of the three answers when the database stops answering. These are
# the answers test_every_storage_failure_is_classified.py records as safe, so
# they are pinned here rather than taken on trust.

def _unreachable():
    raise RuntimeError("database unreachable")


def test_an_owner_read_that_fails_is_unavailable_not_nobody(two):
    sid = storage.new_session_id()
    db = two["db"]
    assert db.record_session_owner(sid, two["ids"]["alice"])

    with two["mp"].context() as m:
        m.setattr(db, "_get_engine", _unreachable)
        assert db.session_owner(sid) is db.UNAVAILABLE


def test_an_owner_record_that_fails_does_not_refuse_the_sellers_photos(two):
    sid = storage.new_session_id()
    db = two["db"]
    record = db.record_session_owner
    answers = []

    def record_while_the_database_fails(*args):
        with two["mp"].context() as m:
            m.setattr(db, "_get_engine", _unreachable)
            answers.append(record(*args))
        return answers[-1]

    two["mp"].setattr(db, "record_session_owner", record_while_the_database_fails)

    r = _add_photo(two["alice"], sid)

    assert r.status_code == 200, r.text
    assert answers == [False]
    assert db.session_owner(sid) is None


def test_ids_a_deleted_account_could_not_forget_stay_closed(two):
    """A forget that fails leaves the rows, and a row naming an account that
    is no longer there closes its id to everyone.

    The second half uses an account id with no user behind it rather than
    db.delete_user: account deletion is to forget these rows in its own
    transaction (handed to its owner), after which an id that could not be
    forgotten is not something delete_user leaves behind."""
    sid = storage.new_session_id()
    db = two["db"]
    assert db.record_session_owner(sid, two["ids"]["alice"])
    with two["mp"].context() as m:
        m.setattr(db, "_get_engine", _unreachable)
        assert db.forget_session_owners(two["ids"]["alice"]) == 0
    assert db.session_owner(sid) == two["ids"]["alice"]

    left = storage.new_session_id()
    assert db.record_session_owner(left, "u-an-account-since-deleted")
    for who in ("bob", "nobody", "alice"):
        assert _save(two[who], left).status_code == 404, who
        assert _add_photo(two[who], left).status_code == 404, who
    assert db.get_listing(left) is None
