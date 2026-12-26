"""A signed photo link opens one photo, of one listing, for a while.

eBay fetches a listing's pictures from the URLs a publish hands it, with no
cookie and no header, and it does so while the listing is still a draft --
which, now that a draft's photos are its owner's alone, it would be refused.
So the publish hands eBay (and Depop, and every CSV export) the photo's
ordinary /media URL with a `sig` that opens exactly that photo for about a
week. After that the listing is published and its photos are public anyway,
and a draft that never made it goes private again.

The link is the key, so the tests here are about its edges: the wrong photo,
the wrong listing, a video, a link that has run out or been tampered with,
and a server whose secret has changed all open nothing; a good link works
even while the database cannot answer, because eBay must not be turned away
by an outage it would then read as a missing photo.
"""
from __future__ import annotations

import re
import time
import uuid

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402

from backend import config, main, redact, storage  # noqa: E402
from backend.models import Listing  # noqa: E402
from backend.services import ebay, image_import, media_access  # noqa: E402

JPEG = b"\xff\xd8\xff\xe0 a draft's photo"


@pytest.fixture
def draft(dbmod, monkeypatch, tmp_path):
    monkeypatch.setattr(config, "SESSIONS_DIR", tmp_path / "sessions")
    monkeypatch.setattr(config, "MEDIA_ACCESS_MODE", "enforce")
    media_access.reset_caches()
    sid = uuid.uuid4().hex
    opt = storage.optimized_dir(sid)
    (opt / "img_000.jpg").write_bytes(JPEG)
    (opt / "img_001.jpg").write_bytes(JPEG + b" two")
    assert dbmod.upsert_listing(sid, {"title": "x",
                                      "images": ["img_000.jpg", "img_001.jpg"]},
                                status="draft", user_id="owner-1")
    yield dbmod, sid, TestClient(main.app)
    media_access.reset_caches()


def _path(url: str) -> str:
    return url.replace("http://testserver", "")


def test_the_link_opens_the_photo_to_anyone(draft):
    _db, sid, stranger = draft
    url = media_access.signed_photo_url("http://testserver", sid, "img_000.jpg")
    res = stranger.get(_path(url))
    assert res.status_code == 200 and res.content == JPEG
    # The same URL without its signature is the owner's alone.
    assert stranger.get(_path(url).split("?")[0]).status_code == 404


def test_the_link_opens_no_other_photo(draft):
    _db, sid, stranger = draft
    sig = media_access.photo_signature(sid, "img_000.jpg")
    res = stranger.get(f"/media/{sid}/optimized/img_001.jpg?sig={sig}")
    assert res.status_code == 404


def test_the_link_opens_nothing_in_another_listing(draft):
    db, sid, stranger = draft
    other = uuid.uuid4().hex
    (storage.optimized_dir(other) / "img_000.jpg").write_bytes(JPEG)
    db.upsert_listing(other, {"images": ["img_000.jpg"]}, status="draft",
                      user_id="owner-2")
    sig = media_access.photo_signature(sid, "img_000.jpg")
    assert stranger.get(f"/media/{other}/optimized/img_000.jpg?sig={sig}") \
        .status_code == 404


def test_the_link_does_not_open_a_video(draft):
    _db, sid, stranger = draft
    name = "video_0123456789abcdef.mp4"
    (storage.video_dir(sid) / name).write_bytes(b"mp4")
    sig = media_access.photo_signature(sid, name)
    assert stranger.get(f"/media/{sid}/video/{name}?sig={sig}").status_code == 404


def test_a_link_that_has_run_out_opens_nothing(draft):
    _db, sid, stranger = draft
    then = time.time() - (config.MEDIA_LINK_TTL_DAYS + 2) * 86400
    url = media_access.signed_photo_url("", sid, "img_000.jpg", now=then)
    assert stranger.get(url).status_code == 404


@pytest.mark.parametrize("change", ["flip", "later", "upper", "short", "junk"])
def test_a_tampered_link_opens_nothing(draft, change):
    _db, sid, stranger = draft
    sig = media_access.photo_signature(sid, "img_000.jpg")
    forged = {
        "flip": sig[:-1] + ("0" if sig[-1] != "0" else "1"),
        # A later expiry with the old MAC: the expiry is signed too.
        "later": f"{int(sig[:8], 16) + 86400:08x}" + sig[8:],
        "upper": sig.upper(),
        "short": sig[:-2],
        "junk": "x" * 40,
    }[change]
    res = stranger.get(f"/media/{sid}/optimized/img_000.jpg?sig={forged}")
    assert res.status_code == 404


def test_a_new_server_secret_retires_every_link(draft, monkeypatch):
    """Rotating SECRET_KEY invalidates outstanding links (and tickets). A
    published listing's photos are public without one, so what it costs is
    the links to drafts -- which is the owner's call to make, knowingly."""
    _db, sid, stranger = draft
    url = media_access.signed_photo_url("", sid, "img_000.jpg")
    monkeypatch.setattr(config, "SECRET_KEY", "a-rotated-secret-0123456789abcdef")
    media_access.reset_caches()
    assert stranger.get(url).status_code == 404


def test_a_shorter_lifetime_retires_the_longer_links_at_once(draft, monkeypatch):
    """Lowering MEDIA_LINK_TTL_DAYS is the owner's lever on links that went
    further than meant -- a CSV export forwarded on -- short of rotating
    SECRET_KEY, which signs every seller out. A link minted under the old,
    longer lifetime stops now, not weeks from now; one the new lifetime
    could have minted keeps working."""
    _db, sid, stranger = draft
    monkeypatch.setattr(config, "MEDIA_LINK_TTL_DAYS", 90)
    long_link = media_access.signed_photo_url("", sid, "img_000.jpg")
    monkeypatch.setattr(config, "MEDIA_LINK_TTL_DAYS", 7)
    three_days_old = media_access.signed_photo_url(
        "", sid, "img_000.jpg", now=time.time() - 3 * 86400)
    assert stranger.get(long_link).status_code == 404
    assert stranger.get(three_days_old).status_code == 200
    # Raising the lifetime again leaves the links minted meanwhile alone.
    monkeypatch.setattr(config, "MEDIA_LINK_TTL_DAYS", 30)
    assert stranger.get(three_days_old).status_code == 200


def test_a_link_from_a_clock_a_little_ahead_still_opens(draft):
    """Links are minted and checked on whichever machine takes the request,
    and two clocks are never quite the same. One a minute ahead minted just
    past a midnight; this one has not reached it yet."""
    _db, sid, _stranger = draft
    midnight = 20443 * 86400
    ttl = config.MEDIA_LINK_TTL_DAYS * 86400
    sig = media_access.photo_signature(sid, "img_000.jpg",
                                       now=midnight - ttl + 30)
    assert media_access.photo_signature_ok(sid, "img_000.jpg", sig,
                                           now=midnight - ttl - 30)


def test_a_good_link_works_while_the_database_cannot_answer(draft, monkeypatch):
    db, sid, stranger = draft
    url = media_access.signed_photo_url("", sid, "img_000.jpg")
    monkeypatch.setattr(db, "get_listing_strict", lambda _id: db.UNAVAILABLE)
    media_access.reset_caches()
    assert stranger.get(url).status_code == 200
    assert stranger.get(url.split("?")[0]).status_code == 503


def test_one_days_links_are_the_same_link(draft):
    """So eBay is not made to download an unchanged photo again because the
    seller revised a listing twice in an afternoon."""
    _db, sid, _stranger = draft
    morning = 1_766_200_000 - (1_766_200_000 % 86400) + 3600
    evening = morning + 20 * 3600
    assert media_access.photo_signature(sid, "img_000.jpg", now=morning) \
        == media_access.photo_signature(sid, "img_000.jpg", now=evening)
    expires = media_access.link_expiry(now=morning)
    assert expires % 86400 == 0
    assert expires - morning >= config.MEDIA_LINK_TTL_DAYS * 86400


def test_ebay_is_handed_signed_links_it_can_fetch(draft):
    """What a publish (and Depop's, which reads the same list) sends."""
    _db, sid, stranger = draft
    urls = ebay.image_urls_for(sid, Listing(images=["img_000.jpg", "img_001.jpg"]),
                               "http://testserver")
    assert [u.split("?")[0] for u in urls] == [
        f"http://testserver/media/{sid}/optimized/img_000.jpg",
        f"http://testserver/media/{sid}/optimized/img_001.jpg"]
    for url in urls:
        assert re.search(r"\?sig=[0-9a-f]{40}$", url)
        assert stranger.get(_path(url)).status_code == 200


def test_a_link_ebay_echoes_back_is_still_recognised_as_ours(draft, monkeypatch):
    """The store sync adopts a picture eBay left on our host instead of
    fetching it (services/image_import.own_media_ref). The signature rides in
    the query, so the path that recognises it is unchanged."""
    _db, sid, _stranger = draft
    monkeypatch.setattr(config, "APP_ORIGINS", ["https://app.thryftshop.com"])
    url = media_access.signed_photo_url("https://app.thryftshop.com", sid,
                                        "img_000.jpg")
    assert image_import.own_media_ref(url) == (sid, "img_000.jpg")


def test_the_signature_is_a_shape_every_log_scrub_removes():
    """The access log scrubs a path with a query through redact.scrub, as do
    the app's own log lines and error rows."""
    sig = media_access.photo_signature("abc", "img_000.jpg")
    assert re.fullmatch(r"[0-9a-f]{40}", sig)
    assert sig not in redact.scrub(f"/media/abc/optimized/img_000.jpg?sig={sig}")
