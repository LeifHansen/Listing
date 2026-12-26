"""A media ticket shows the native app its own photos, and nothing else.

The iOS and Android shells sign in with a bearer header, and an <img> or a
<video> cannot send one. Once a draft's media is owner-only, those tags need
another key, and it has to go in the URL. Putting the session token there
would park a 30-day login in every access log and image cache, so the shell
gets a media ticket instead (`GET /api/media-ticket`) and builds
`/media/t/<ticket>/<session>/...`.

What makes that safe is everything the ticket cannot do, so that is what this
pins: it opens only its own account's media, it is refused when it has run
out, when the account logged out everywhere or was disabled, and when the
server's lifetime for it has been shortened; it is never a session for any
/api route; and it does not survive in the access log.
"""
from __future__ import annotations

import io
import logging
import re
import secrets
import time
import uuid

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402
from PIL import Image  # noqa: E402

from backend import config, main, ratelimit, redact, storage  # noqa: E402
from backend.services import media_access  # noqa: E402


def _jpeg() -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (40, 30), (10, 120, 60)).save(buf, "JPEG")
    return buf.getvalue()


PHOTO = _jpeg()
MP4 = b"\x00\x00\x00\x18ftypmp42" + bytes(range(256)) * 16


class Seller:
    def __init__(self, db, client, email):
        r = client.post("/api/auth/signup",
                        json={"email": email, "password": "a-long-passphrase"})
        assert r.status_code < 400, r.text
        self.db, self.client = db, client
        self.id = r.json()["user"]["id"]
        self.token = r.json()["token"]

    def draft(self, status="draft"):
        sid = uuid.uuid4().hex
        (storage.optimized_dir(sid) / "img_000.jpg").write_bytes(PHOTO)
        video = f"video_{secrets.token_hex(8)}.mp4"
        (storage.video_dir(sid) / video).write_bytes(MP4)
        assert self.db.upsert_listing(sid, {"title": "Wool coat",
                                            "images": ["img_000.jpg"]},
                                      status=status, user_id=self.id)
        return sid, video

    def ticket(self) -> dict:
        res = self.client.get("/api/media-ticket")
        assert res.status_code == 200, res.text
        return res.json()


@pytest.fixture
def app(dbmod, monkeypatch, tmp_path):
    monkeypatch.setattr(config, "SESSIONS_DIR", tmp_path / "sessions")
    monkeypatch.setattr(config, "MEDIA_ACCESS_MODE", "enforce")
    media_access.reset_caches()
    ratelimit.reset()
    alice = Seller(dbmod, TestClient(main.app), "alice@example.com")
    bob = Seller(dbmod, TestClient(main.app), "bob@example.com")
    # The shell's <img>: no cookie and no header, only the URL.
    img = TestClient(main.app)
    yield alice, bob, img
    media_access.reset_caches()


def _photo(ticket, sid, v=""):
    return f"/media/t/{ticket}/{sid}/optimized/img_000.jpg" + (f"?v={v}" if v else "")


def _video(ticket, sid, video):
    return f"/media/t/{ticket}/{sid}/video/{video}"


# --- the endpoint ------------------------------------------------------------------

def test_a_signed_in_seller_gets_a_ticket_and_the_prefix_to_use_it(app):
    alice, _bob, _img = app
    body = alice.ticket()
    assert re.fullmatch(r"[0-9a-f]{40}", body["ticket"])
    assert body["path_prefix"] == f"/media/t/{body['ticket']}"
    hours = config.MEDIA_TICKET_HOURS * 3600
    assert hours <= body["expires_in"] <= 2 * hours
    assert 0 <= body["refresh_after"] <= hours
    assert body["expires_at"].endswith("Z")


def test_the_native_app_asks_with_its_bearer_token(app):
    alice, _bob, img = app
    res = img.get("/api/media-ticket",
                  headers={"Authorization": f"Bearer {alice.token}"})
    assert res.status_code == 200
    assert res.json()["ticket"] == alice.ticket()["ticket"]


def test_nobody_gets_a_ticket_without_signing_in(app):
    _alice, _bob, img = app
    res = img.get("/api/media-ticket")
    assert res.status_code == 401
    assert res.json()["code"] == "login_required"
    assert res.json()["detail"]


def test_a_ticket_is_the_same_all_period_and_each_accounts_own(app):
    """The app's image cache is keyed by URL: a ticket that changed on every
    call would re-download every photo on every launch."""
    alice, bob, _img = app
    assert alice.ticket()["ticket"] == alice.ticket()["ticket"]
    assert alice.ticket()["ticket"] != bob.ticket()["ticket"]


# --- what it opens -------------------------------------------------------------------

def test_the_ticket_opens_its_owners_draft_photo_and_video(app):
    alice, _bob, img = app
    sid, video = alice.draft()
    ticket = alice.ticket()["ticket"]
    res = img.get(_photo(ticket, sid, v="7"))
    assert res.status_code == 200 and res.content == PHOTO
    assert res.headers["cache-control"] == "private, no-cache"
    res = img.get(_video(ticket, sid, video))
    assert res.status_code == 200 and res.content == MP4
    assert res.headers["content-type"] == "video/mp4"


def test_a_player_can_seek_through_the_ticketed_video(app):
    """A <video> asks for byte ranges; without a 206 it cannot seek, and some
    players will not start at all."""
    alice, _bob, img = app
    sid, video = alice.draft()
    ticket = alice.ticket()["ticket"]
    res = img.get(_video(ticket, sid, video), headers={"Range": "bytes=0-99"})
    assert res.status_code == 206
    assert res.headers["content-range"] == f"bytes 0-99/{len(MP4)}"
    assert res.content == MP4[:100]
    assert res.headers["content-type"] == "video/mp4"


def test_the_ticket_opens_nothing_of_another_seller(app):
    alice, bob, img = app
    sid, video = alice.draft()
    ticket = bob.ticket()["ticket"]
    assert img.get(_photo(ticket, sid)).status_code == 404
    assert img.get(_video(ticket, sid, video)).status_code == 404


@pytest.mark.parametrize("ticket", [
    "0" * 40, "f" * 40, "not-a-ticket", "A" * 40, "1" * 39, "1" * 41])
def test_a_made_up_ticket_opens_nothing(app, ticket):
    alice, _bob, img = app
    sid, video = alice.draft()
    assert img.get(_photo(ticket, sid)).status_code == 404
    assert img.get(_video(ticket, sid, video)).status_code == 404


def test_a_ticket_that_has_run_out_opens_nothing(app):
    alice, _bob, img = app
    sid, _video = alice.draft()
    user = alice.db.get_user_by_id(alice.id)
    long_ago = time.time() - 3 * config.MEDIA_TICKET_HOURS * 3600
    stale = media_access.issue_ticket(user, now=long_ago)["ticket"]
    assert img.get(_photo(stale, sid)).status_code == 404


def test_shortening_the_lifetime_retires_longer_tickets_at_once(app, monkeypatch):
    alice, _bob, img = app
    sid, _video = alice.draft()
    ticket = alice.ticket()["ticket"]
    monkeypatch.setattr(config, "MEDIA_TICKET_HOURS", 1)
    assert img.get(_photo(ticket, sid)).status_code == 404
    assert img.get(_photo(alice.ticket()["ticket"], sid)).status_code == 200


def test_logging_out_everywhere_ends_the_tickets_too(app):
    """The button that ends every session must end the key to the media."""
    alice, _bob, img = app
    sid, _video = alice.draft()
    ticket = alice.ticket()["ticket"]
    assert img.get(_photo(ticket, sid)).status_code == 200
    res = alice.client.post("/api/auth/logout-everywhere")
    assert res.status_code == 200, res.text
    media_access.reset_caches()
    assert img.get(_photo(ticket, sid)).status_code == 404


def test_a_disabled_accounts_ticket_opens_nothing(app):
    alice, _bob, img = app
    sid, _video = alice.draft()
    ticket = alice.ticket()["ticket"]
    alice.db.set_user_disabled(alice.id, True)
    media_access.reset_caches()
    assert img.get(_photo(ticket, sid)).status_code == 404


def test_a_published_photo_needs_no_ticket_at_either_address(app):
    alice, _bob, img = app
    sid, video = alice.draft(status="published")
    assert img.get(_photo("0" * 40, sid)).status_code == 200
    assert img.get(f"/media/{sid}/optimized/img_000.jpg").status_code == 200
    # ...but its video is still the owner's.
    assert img.get(_video("0" * 40, sid, video)).status_code == 404


def test_report_mode_serves_a_bad_ticket_and_off_ignores_it(app, monkeypatch):
    """The installed apps that have no ticket yet keep working until the
    switch says enforce."""
    alice, _bob, img = app
    sid, video = alice.draft()
    for mode in ("report", "off"):
        monkeypatch.setattr(config, "MEDIA_ACCESS_MODE", mode)
        assert img.get(_photo("0" * 40, sid)).status_code == 200
        assert img.get(_video("0" * 40, sid, video)).status_code == 200


# --- what it is not ---------------------------------------------------------------

def test_a_ticket_is_never_a_session(app):
    """Read-only, media-only: as a bearer token or as the cookie it signs
    nobody in, so it cannot be turned into an account's API."""
    alice, _bob, img = app
    ticket = alice.ticket()["ticket"]
    me = img.get("/api/auth/me", headers={"Authorization": f"Bearer {ticket}"})
    assert me.status_code == 200 and me.json()["user"] is None
    img.cookies.set("thryft_session", ticket)
    assert img.get("/api/auth/me").json()["user"] is None
    assert img.get("/api/media-ticket").status_code == 401


def test_the_ticket_never_reaches_the_access_log(app):
    """uvicorn's access log has its own handler; the app's redaction never
    sees it. The ticket must not be there, the session id may be."""
    alice, _bob, _img = app
    sid, _video = alice.draft()
    ticket = alice.ticket()["ticket"]
    access = logging.getLogger("uvicorn.access")
    for path in (_photo(ticket, sid), _photo(ticket, sid, v="3")):
        record = logging.LogRecord(
            "uvicorn.access", logging.INFO, __file__, 0,
            '%s - "%s %s HTTP/%s" %d', ("1.2.3.4:5", "GET", path, "1.1", 200),
            None)
        for f in access.filters:
            f.filter(record)
        line = record.getMessage()
        assert ticket not in line, line
        assert "/optimized/img_000.jpg" in line


def test_the_ticket_is_a_shape_every_log_scrub_removes(app):
    """Any other line it reaches -- an error row, a 503's warning naming the
    path -- goes through redact.scrub, which removes long hex runs."""
    alice, _bob, _img = app
    ticket = alice.ticket()["ticket"]
    assert ticket not in redact.scrub(f"GET /media/t/{ticket}/abc/optimized/x.jpg")
