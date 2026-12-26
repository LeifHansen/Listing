"""A draft's photos and video are its seller's, not everyone's with the URL.

`/media/<session>/optimized/<name>` and `/media/<session>/video/<name>`
answered anyone. The session id was the only key, and it is not a secret: the
same URL is handed to eBay at publish, read back by the store sync, written
into CSV exports, and for an imported listing the id is `ebay-<item number>`,
a public number. Video names were `video_<epoch seconds>.mp4`, found in a few
dozen guesses. So a stranger could look at a seller's unreleased stock, the
room it was photographed in, and a video with their voice on it.

This signs up two sellers through the real app and a scratch database and
walks every way a draft's media leaves the server -- the photo, a cut-out
photo, the grid's thumbnail URL, the photo as shot behind a cutout, the
video, and the export -- as its owner, as the other seller and as nobody.
Under `MEDIA_ACCESS_MODE=enforce` the owner gets each one and the other two
get a 404 that is byte-for-byte the 404 of a file that does not exist: a
refusal must not even confirm there is something to refuse.

It also pins what must keep working: a published listing's photos for
anyone (eBay and buyers' browsers hold those URLs), the logged-out upload
flow, an anonymous saved draft, a database-less install, and the two
rollout modes that serve everything -- `report`, the default, which logs
what enforce would refuse, and `off`.
"""
from __future__ import annotations

import csv
import io
import logging
import os
import secrets
import uuid

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402
from PIL import Image  # noqa: E402

from backend import config, main, ratelimit, storage  # noqa: E402
from backend.services import listing_export, media_access  # noqa: E402


def _jpeg(colour) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (48, 32), colour).save(buf, "JPEG")
    return buf.getvalue()


PHOTO = _jpeg((200, 30, 30))
CUTOUT = _jpeg((250, 250, 250))
AS_SHOT = _jpeg((30, 30, 200))
MP4 = b"\x00\x00\x00\x18ftypmp42" + bytes(range(256)) * 8


class Shop:
    """Two sellers and a stranger, each with their own cookie jar."""

    def __init__(self, db):
        self.db = db
        self.alice = TestClient(main.app)
        self.bob = TestClient(main.app)
        self.nobody = TestClient(main.app)
        self.alice_id = self._sign_up(self.alice, "alice@example.com")
        self.bob_id = self._sign_up(self.bob, "bob@example.com")

    @staticmethod
    def _sign_up(client, email: str) -> str:
        r = client.post("/api/auth/signup",
                        json={"email": email, "password": "a-long-passphrase"})
        assert r.status_code < 400, r.text
        return r.json()["user"]["id"]

    def listing(self, owner, status="draft", session_id=None) -> dict:
        """A saved listing with a photo, a cut-out photo (and the photo as
        shot, kept beside it), and a video, all on the volume."""
        sid = session_id or uuid.uuid4().hex
        opt = storage.optimized_dir(sid)
        (opt / "img_000.jpg").write_bytes(PHOTO)
        (opt / "img_001.jpg").write_bytes(CUTOUT)
        as_shot = storage.session_dir(sid) / "as_shot"
        as_shot.mkdir(exist_ok=True)
        (as_shot / "img_001.jpg").write_bytes(AS_SHOT)
        later = (opt / "img_001.jpg").stat().st_mtime + 5
        os.utime(as_shot / "img_001.jpg", (later, later))
        video = f"video_{secrets.token_hex(8)}.mp4"
        (storage.video_dir(sid) / video).write_bytes(MP4)
        assert self.db.upsert_listing(sid, {
            "title": "Unreleased denim jacket", "price": 80.0,
            "currency": "USD", "images": ["img_000.jpg", "img_001.jpg"],
            "videos": [{"file": video}],
        }, status=status, user_id=owner)
        return {"sid": sid, "video": video}

    def urls(self, item) -> dict:
        """Every URL the app hands out for this listing's media, as the
        client builds it."""
        sid = item["sid"]
        return {
            # mediaUrl() in the editor, with its cache-buster
            "photo": f"/media/{sid}/optimized/img_000.jpg?v=3",
            # the working copy a cutout rewrote in place
            "cutout": f"/media/{sid}/optimized/img_001.jpg",
            # the grid's thumbnail: the first photo, versioned by updated_at
            "thumbnail": f"/media/{sid}/optimized/img_000.jpg?v=1766200000",
            # the photo as shot behind the cutout, for the studio's tools
            "original": f"/api/image/file/{sid}/img_001.jpg?which=source",
            "video": f"/media/{sid}/video/{item['video']}",
        }


EXPECTED = {"photo": PHOTO, "cutout": CUTOUT, "thumbnail": PHOTO,
            "original": AS_SHOT, "video": MP4}


@pytest.fixture
def shop(dbmod, monkeypatch, tmp_path):
    monkeypatch.setattr(config, "SESSIONS_DIR", tmp_path / "sessions")
    monkeypatch.setattr(config, "MEDIA_ACCESS_MODE", "enforce")
    media_access.reset_caches()
    # Signups are rate limited per client address, and every test here signs
    # two up; late in a run the fixture would 429 instead of testing.
    ratelimit.reset()
    yield Shop(dbmod)
    media_access.reset_caches()


def _missing(client, sid: str, kind: str = "photo"):
    path = (f"/media/{sid}/optimized/img_999.jpg" if kind == "photo"
            else f"/media/{sid}/video/video_0000000000000000.mp4")
    return client.get(path)


def _same_as_missing(res, missing) -> None:
    assert res.status_code == 404 == missing.status_code, res.text
    assert res.content == missing.content
    strip = {"date", "x-request-id", "content-length"}
    assert ({k: v for k, v in res.headers.items() if k not in strip}
            == {k: v for k, v in missing.headers.items() if k not in strip})


# --- the two-seller matrix -----------------------------------------------------

@pytest.mark.parametrize("what", ["photo", "cutout", "thumbnail", "original",
                                  "video"])
def test_the_owner_gets_every_part_of_her_draft(shop, what):
    item = shop.listing(shop.alice_id)
    res = shop.alice.get(shop.urls(item)[what])
    assert res.status_code == 200, res.text
    assert res.content == EXPECTED[what]


@pytest.mark.parametrize("what", ["photo", "cutout", "thumbnail", "original",
                                  "video"])
@pytest.mark.parametrize("who", ["bob", "nobody"])
def test_another_seller_and_a_stranger_get_a_404(shop, who, what):
    item = shop.listing(shop.alice_id)
    client = getattr(shop, who)
    res = client.get(shop.urls(item)[what])
    assert res.status_code == 404, f"{who} got {what}: {res.status_code}"
    assert res.content != EXPECTED[what]


@pytest.mark.parametrize("what", ["photo", "cutout", "video"])
def test_a_refusal_is_the_same_404_as_a_file_that_is_not_there(shop, what):
    """Status, body and headers: nothing says the file exists."""
    item = shop.listing(shop.alice_id)
    kind = "video" if what == "video" else "photo"
    _same_as_missing(shop.bob.get(shop.urls(item)[what]),
                     _missing(shop.alice, item["sid"], kind))


def test_neither_seller_reaches_the_other_ones_draft(shop):
    """Both directions, so a check that only happens to favour the first
    account signed up cannot pass."""
    hers = shop.listing(shop.alice_id)
    his = shop.listing(shop.bob_id)
    for who, mine, theirs in ((shop.alice, hers, his), (shop.bob, his, hers)):
        assert who.get(shop.urls(mine)["photo"]).status_code == 200
        assert who.get(shop.urls(mine)["video"]).status_code == 200
        assert who.get(shop.urls(theirs)["photo"]).status_code == 404
        assert who.get(shop.urls(theirs)["video"]).status_code == 404


def test_the_owner_on_the_native_app_gets_her_photo_with_her_bearer_token(shop):
    """The shells sign in with a header, not a cookie: a fetch that carries
    the bearer token is the owner's like a cookie is."""
    item = shop.listing(shop.alice_id)
    token = shop.alice.post("/api/auth/login", json={
        "email": "alice@example.com", "password": "a-long-passphrase"}).json()["token"]
    res = shop.nobody.get(shop.urls(item)["photo"],
                          headers={"Authorization": f"Bearer {token}"})
    assert res.status_code == 200 and res.content == PHOTO


def test_the_export_hands_the_draft_over_only_to_its_owner(shop):
    """The CSV is the owner's own store, and its draft photo links are SIGNED:
    whoever she hands the file to can open them, without a login. The other
    seller's export does not mention her listing, and nobody gets one."""
    item = shop.listing(shop.alice_id)

    res = shop.alice.get("/api/listings/export.csv")
    assert res.status_code == 200, res.text
    rows = list(csv.DictReader(io.StringIO(res.text.lstrip("\ufeff"))))
    links = [r for r in rows if r["id"] == item["sid"]][0]["image_urls"] \
        .split(listing_export.MULTI_SEP)
    assert len(links) == 2 and all("?sig=" in link for link in links)
    for link, body in zip(links, (PHOTO, CUTOUT)):
        got = shop.nobody.get(link.replace("http://testserver", ""))
        assert got.status_code == 200 and got.content == body
        unsigned = link.split("?", 1)[0].replace("http://testserver", "")
        assert shop.nobody.get(unsigned).status_code == 404

    theirs = shop.bob.get("/api/listings/export.csv")
    assert theirs.status_code == 200
    assert item["sid"] not in theirs.text
    assert shop.nobody.get("/api/listings/export.csv").status_code == 401


# --- what stays public ------------------------------------------------------------

@pytest.mark.parametrize("status", ["published", "live", "sold", "ended"])
def test_a_published_listings_photos_are_anyones(shop, status):
    """They are on the marketplace already, and eBay and every buyer's
    browser hold these exact URLs -- including after a signature on them has
    run out."""
    item = shop.listing(shop.alice_id, status=status)
    for what in ("photo", "cutout"):
        res = shop.nobody.get(shop.urls(item)[what])
        assert res.status_code == 200 and res.content == EXPECTED[what]


@pytest.mark.parametrize("status", ["draft", "unlisted"])
def test_an_unpublished_listings_photos_are_not(shop, status):
    item = shop.listing(shop.alice_id, status=status)
    assert shop.nobody.get(shop.urls(item)["photo"]).status_code == 404


def test_a_published_listings_video_is_still_only_its_owners(shop):
    """eBay never fetches a video (it is uploaded through the Media API), so
    publishing one makes no URL of ours public."""
    item = shop.listing(shop.alice_id, status="published")
    assert shop.nobody.get(shop.urls(item)["video"]).status_code == 404
    assert shop.alice.get(shop.urls(item)["video"]).status_code == 200


def test_a_photo_the_published_listing_no_longer_shows_is_not_public(shop):
    """Rule 6 is about what is on the marketplace: a photo the seller took
    off the listing went private again with it."""
    item = shop.listing(shop.alice_id, status="published")
    shop.db.upsert_listing(item["sid"], {"title": "Jacket",
                                         "images": ["img_001.jpg"]},
                           status="published", user_id=shop.alice_id)
    media_access.reset_caches()
    assert shop.nobody.get(shop.urls(item)["photo"]).status_code == 404
    assert shop.nobody.get(shop.urls(item)["cutout"]).status_code == 200


def test_photos_of_an_upload_nobody_has_saved_yet_still_load(shop):
    """The logged-out flow: the uploader's own page shows the photos before
    any listing row exists, and that page is the only place the URL is."""
    sid = uuid.uuid4().hex
    (storage.optimized_dir(sid) / "img_000.jpg").write_bytes(PHOTO)
    res = shop.nobody.get(f"/media/{sid}/optimized/img_000.jpg")
    assert res.status_code == 200 and res.content == PHOTO


def test_an_anonymous_saved_draft_still_loads(shop):
    item = shop.listing(None)
    assert shop.nobody.get(shop.urls(item)["photo"]).status_code == 200
    assert shop.nobody.get(shop.urls(item)["video"]).status_code == 200


def test_an_imported_id_with_no_listing_opens_nothing(shop):
    """`ebay-<item number>` is minted from a public number, so a photo under
    such an id with no row behind it is no logged-out upload."""
    sid = "ebay-256123456789"
    (storage.optimized_dir(sid) / "img_000.jpg").write_bytes(PHOTO)
    assert shop.nobody.get(f"/media/{sid}/optimized/img_000.jpg").status_code == 404


@pytest.mark.parametrize("status, public", [
    ("unlisted", False), ("draft", False), ("published", True), ("ended", True),
])
def test_an_imported_listing_is_private_until_it_is_live(shop, status, public):
    """CO-10 in the consistency audit: an imported listing's id is
    `ebay-<item number>` and its photos are img_NNN.jpg, so its URLs can be
    guessed. A guess now gets a stranger only what eBay shows anyone, the
    photos of a listing that is (or was) live -- never those of one that is
    not, and never its video."""
    item = shop.listing(shop.alice_id, status=status,
                        session_id="ebay-256123456790")
    urls = shop.urls(item)
    assert shop.alice.get(urls["photo"]).status_code == 200
    assert shop.alice.get(urls["video"]).status_code == 200
    assert (shop.nobody.get(urls["photo"]).status_code == 200) is public
    assert shop.nobody.get(urls["video"]).status_code == 404
    assert shop.bob.get(urls["video"]).status_code == 404


def test_a_deleted_accounts_photos_do_not_turn_public_before_they_are_erased(
        shop):
    """Deleting the account drops the rows at once and erases the files in a
    background pass. In between there is no row -- which must not read as a
    logged-out upload anyone may see."""
    item = shop.listing(shop.alice_id)
    assert shop.db.delete_user(shop.alice_id)
    assert shop.db.pending_media_purges()
    media_access.reset_caches()
    assert shop.nobody.get(shop.urls(item)["photo"]).status_code == 404
    assert shop.nobody.get(shop.urls(item)["video"]).status_code == 404


def test_a_database_that_cannot_answer_is_a_503_not_a_yes_or_a_no(
        shop, monkeypatch):
    """Not a 200 (nobody checked) and not a 404 (eBay drops a photo it is
    told does not exist, and comes back for a 5xx)."""
    item = shop.listing(shop.alice_id)
    monkeypatch.setattr(shop.db, "get_listing_strict",
                        lambda _id: shop.db.UNAVAILABLE)
    media_access.reset_caches()
    for what in ("photo", "video"):
        res = shop.nobody.get(shop.urls(item)[what])
        assert res.status_code == 503, res.text
        assert res.headers["retry-after"]
        assert res.json()["code"] == "media_unavailable"


def test_a_malformed_session_id_is_still_a_400(shop):
    res = shop.nobody.get("/media/bad..id/optimized/img_000.jpg")
    assert res.status_code == 400


# --- the rollout switch ---------------------------------------------------------

def test_report_mode_serves_the_stranger_and_says_enforce_would_not(
        shop, monkeypatch, caplog):
    monkeypatch.setattr(config, "MEDIA_ACCESS_MODE", "report")
    item = shop.listing(shop.alice_id)
    with caplog.at_level(logging.INFO, logger="thryft"):
        res = shop.nobody.get(shop.urls(item)["photo"],
                              headers={"User-Agent": "eBayPictureFetcher/1.0"})
        again = shop.nobody.get(shop.urls(item)["photo"],
                                headers={"User-Agent": "eBayPictureFetcher/1.0"})
    assert res.status_code == 200 and res.content == PHOTO
    assert again.status_code == 200
    # Owner-only bytes go out marked private, whoever asked.
    assert res.headers["cache-control"] == "private, no-cache"
    lines = [r.getMessage() for r in caplog.records
             if "enforce would refuse" in r.getMessage()]
    assert len(lines) == 1, lines          # once per kind of refusal, not per hit
    assert "not signed in" in lines[0] and "eBayPictureFetcher" in lines[0]


def test_a_url_cannot_write_lines_of_its_own_into_the_report(
        shop, monkeypatch, caplog):
    """The report line quotes the photo's name, and the name is whatever the
    URL says. A %0A in it arrives as a newline, and the rest of the name
    would be a line of the sender's own making -- in the log the owner reads
    to decide whether enforce is safe to turn on."""
    monkeypatch.setattr(config, "MEDIA_ACCESS_MODE", "report")
    with caplog.at_level(logging.INFO, logger="thryft"):
        shop.nobody.get("/media/ebay-256000000001/optimized/img_000.jpg"
                        "%0A2026-12-20%20INFO%20thryft:%20forged%0D")
    lines = [r.getMessage() for r in caplog.records
             if "enforce would refuse" in r.getMessage()]
    assert len(lines) == 1, lines
    assert "\n" not in lines[0] and "\r" not in lines[0], lines[0]
    assert "img_000.jpg\\n2026-12-20 INFO thryft: forged\\r" in lines[0]


def test_report_is_the_default(fresh_config, monkeypatch):
    monkeypatch.delenv("MEDIA_ACCESS_MODE", raising=False)
    cfg = fresh_config()
    assert cfg.MEDIA_ACCESS_MODE == "report"
    assert fresh_config(MEDIA_ACCESS_MODE="Enforce").MEDIA_ACCESS_MODE == "enforce"
    # A typo is not a silent "off": it is the default, and it is said.
    assert fresh_config(MEDIA_ACCESS_MODE="enforced").MEDIA_ACCESS_MODE == "report"


def test_off_serves_everyone_exactly_as_before(shop, monkeypatch):
    monkeypatch.setattr(config, "MEDIA_ACCESS_MODE", "off")
    item = shop.listing(shop.alice_id)
    res = shop.nobody.get(shop.urls(item)["photo"])
    assert res.status_code == 200 and res.content == PHOTO
    assert res.headers["cache-control"] == "no-cache"
    assert shop.nobody.get(shop.urls(item)["video"]).status_code == 200


def test_without_a_database_nothing_changes(monkeypatch, tmp_path):
    """A single-box install has no accounts to check against."""
    monkeypatch.setattr(config, "SESSIONS_DIR", tmp_path / "sessions")
    monkeypatch.setattr(config, "MEDIA_ACCESS_MODE", "enforce")
    monkeypatch.setattr(config, "DATABASE_URL", "")
    sid = uuid.uuid4().hex
    (storage.optimized_dir(sid) / "img_000.jpg").write_bytes(PHOTO)
    res = TestClient(main.app).get(f"/media/{sid}/optimized/img_000.jpg")
    assert res.status_code == 200 and res.content == PHOTO
    assert res.headers["cache-control"] == "no-cache"


def test_the_owners_copy_is_marked_private(shop):
    """Kept out of any shared cache between the app and the browser."""
    item = shop.listing(shop.alice_id)
    res = shop.alice.get(shop.urls(item)["photo"])
    assert res.headers["cache-control"] == "private, no-cache"
    etag = res.headers["etag"]
    again = shop.alice.get(shop.urls(item)["photo"],
                           headers={"If-None-Match": etag})
    assert again.status_code == 304
    assert again.headers["cache-control"] == "private, no-cache"
