"""No listing photo or video is ever handed out as a public bucket URL.

`R2_PUBLIC_BASE_URL` is documented as a supported production setting: with
it, the bucket answers anyone at `<base>/<key>`, forever. Every photo and
video the app keeps lives in that bucket under `sessions/<session>/...`,
drafts included -- they are pushed there at upload, before any listing
exists. With the setting on, the app minted those permanent public URLs
itself: for eBay at publish, in the CSV export, for the image search
engines and as the /media redirect for an offloaded photo or video. So no
check the app makes could keep a draft private while it was set.

Now nothing under `sessions/` is given a public URL, whatever the setting
says. What leaves the server for a listing photo is the app's own /media URL
(signed while the listing is not public), and a /media redirect to the
bucket is a presigned URL that expires within the hour, as it always was in
presigned mode. A public URL is still made for a key under `public/`, the one
place the setting can mean what it says.

Nothing here reaches the network: storage is configured with made-up
credentials, the presigner is a stand-in and building the real client fails
the test.
"""
from __future__ import annotations

import re

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402

from backend import main, objstore  # noqa: E402
from backend.models import Listing  # noqa: E402
from backend.services import ebay, listing_export, media_access  # noqa: E402

PUBLIC = "https://img.example.com"
SIGNED = "https://acct.r2.cloudflarestorage.com/thryft/"
SID = "3aaeb40637a1aaeb40637a1aaeb40637"
VIDEO = "video_0123456789abcdef.mp4"


@pytest.fixture
def public_bucket(fresh_config, monkeypatch):
    """Storage on, in public-URL mode, with a presigner that signs nothing for
    real and a client that must never be built."""
    monkeypatch.delenv("MEDIA_ACCESS_MODE", raising=False)
    cfg = fresh_config(R2_ACCOUNT_ID="acct", R2_ACCESS_KEY_ID="k",
                       R2_SECRET_ACCESS_KEY="s",
                       R2_PUBLIC_BASE_URL=PUBLIC + "/")
    assert cfg.r2_public_urls() and objstore.enabled()

    def no_network():
        raise AssertionError("a test reached for the real bucket")

    monkeypatch.setattr(objstore, "_get_client", no_network)
    monkeypatch.setattr(
        objstore, "presigned_get",
        lambda key, expires=3600: (f"{SIGNED}{key}?X-Amz-Expires={expires}"
                                   "&X-Amz-Signature=f00d"))
    media_access.reset_caches()
    yield cfg
    media_access.reset_caches()


def _is_public(url: str) -> bool:
    return url.startswith(PUBLIC)


@pytest.mark.parametrize("key", [
    objstore.key_for(SID, "img_000.jpg"),
    objstore.key_for(SID, "img_000.jpg", kind="as_shot"),
    objstore.key_for("ebay-256123456789", "img_001.jpg"),
    objstore.video_key_for(SID, VIDEO),
])
def test_the_bucket_url_for_a_listings_media_is_presigned(public_bucket, key):
    url = objstore.url_for(key)
    assert url and url.startswith(SIGNED + key), url
    assert not _is_public(url)


def test_the_error_archive_is_not_given_a_public_url_either(public_bucket):
    """The bucket also holds the error-log archive, under a key anyone can
    guess from a date."""
    url = objstore.url_for("ops/errors/2026/12/20.jsonl.gz")
    assert url and not _is_public(url)


@pytest.mark.parametrize("key", [
    objstore.key_for(SID, "img_000.jpg"),
    objstore.video_key_for(SID, VIDEO),
    "/sessions/x/optimized/img_000.jpg",
    "ops/errors/2026/12/20.jsonl.gz",
    "public/../sessions/x/optimized/img_000.jpg",
    "",
])
def test_no_public_url_can_be_made_outside_the_public_folder(public_bucket, key):
    with pytest.raises(ValueError):
        objstore.public_url(key)


def test_the_public_folder_keeps_its_public_url(public_bucket):
    key = "public/models/cutout-v2.onnx"
    assert objstore.public_url(key) == f"{PUBLIC}/{key}"
    assert objstore.url_for(key) == f"{PUBLIC}/{key}"


def test_ebay_is_handed_the_apps_own_signed_links(public_bucket):
    names = ["img_000.jpg", "img_001.jpg"]
    urls = ebay.image_urls_for(SID, Listing(images=names), "https://api.test")
    assert len(urls) == 2
    for url, name in zip(urls, names):
        assert not _is_public(url)
        assert re.fullmatch(
            rf"https://api\.test/media/{SID}/optimized/{name}\?sig=[0-9a-f]{{40}}",
            url), url


@pytest.mark.parametrize("status, signed", [
    ("draft", True), ("unlisted", True), ("", True),
    ("published", False), ("sold", False),
])
def test_an_export_links_to_the_app_never_to_the_bucket(public_bucket, status,
                                                         signed):
    links = listing_export.image_links(SID, {"images": ["img_000.jpg"]},
                                       "https://api.test", status=status)
    assert len(links) == 1 and not _is_public(links[0])
    assert links[0].startswith(f"https://api.test/media/{SID}/optimized/img_000.jpg")
    assert ("?sig=" in links[0]) is signed


@pytest.fixture
def api(public_bucket):
    """The app, with storage as above and nothing on the volume (the data
    folder is a fresh temporary one): every photo and video has been
    offloaded, as the reclaim pass leaves an older listing's."""
    assert not (public_bucket.SESSIONS_DIR / SID).exists()
    return TestClient(main.app, raise_server_exceptions=False)


def test_an_offloaded_photo_redirects_to_a_presigned_url(api):
    res = api.get(f"/media/{SID}/optimized/img_000.jpg?v=abc123",
                  follow_redirects=False)
    assert res.status_code in (302, 307), res.text
    where = res.headers["location"]
    assert where.startswith(SIGNED + objstore.key_for(SID, "img_000.jpg")), where
    # A presigned URL is signed as it stands: nothing may be bolted onto it.
    assert "v=abc123" not in where
    assert res.headers["cache-control"] == "private, max-age=300"


def test_an_offloaded_video_redirects_to_a_presigned_url(api):
    res = api.get(f"/media/{SID}/video/{VIDEO}", follow_redirects=False)
    assert res.status_code in (302, 307), res.text
    assert res.headers["location"].startswith(
        SIGNED + objstore.video_key_for(SID, VIDEO))
