""""Not found" is a claim about the photo, and eBay acts on it.

`/media/{session}/optimized/{name}` serves the local file when it is there. It
is not always there: the reclaim pass frees local copies once they are safely
in R2, so an older listing's photos live only in the bucket and this route
redirects to them.

In presigned mode that redirect needs `objstore.url_for`, which answers None
when the presign fails — and the route fell through to `404 Not found`. The
object exists; we could not write a URL for it. The difference matters because
of who is asking: this URL is what a publish hands eBay as `<PictureURL>`, and
eBay's ingestion reads 404 as "there is no such photo" and drops or rejects it,
while a 5xx is something it will come back for.

The same holds while the bucket is down. A failed start or a network blip
latches storage off for a few minutes, and `objstore.enabled()` reads False
for that time; the route then fell through to the 404 meant for an install
with no bucket at all (IN-08 in the infrastructure audit). It answers 503
with Retry-After now, for a photo and for a video.

Everything else about the route is unchanged: no local file and no object
store configured really is a 404. Public-URL mode signs like presigned mode:
it used to redirect to the bucket's public URL, a permanent copy of a draft's
photo for anyone (ME-02 in the media audit), and a listing photo never gets
one now.
"""
from __future__ import annotations

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402


@pytest.fixture
def client(monkeypatch, tmp_path):
    from backend import main
    # A session directory that exists but holds no optimized copy of the photo.
    monkeypatch.setattr(main.storage, "optimized_path", lambda sid: tmp_path)
    return main, TestClient(main.app, raise_server_exceptions=False)


def _r2(main, monkeypatch, *, enabled=True, public=False, url=None,
        configured=None):
    """Storage as the route sees it. `configured` without `enabled` is the
    latch: credentials set, bucket unreachable for now."""
    monkeypatch.setattr(main.objstore, "enabled", lambda: enabled)
    monkeypatch.setattr(main.config, "r2_configured",
                        lambda: enabled if configured is None else configured)
    monkeypatch.setattr(main.config, "r2_public_urls", lambda: public)
    monkeypatch.setattr(main.objstore, "key_for", lambda sid, name: f"{sid}/{name}")
    monkeypatch.setattr(main.objstore, "url_for", lambda key, expires=0: url)
    monkeypatch.setattr(main.objstore, "public_url",
                        lambda key: f"https://cdn.test/{key}")


def test_a_presign_that_failed_is_not_a_missing_photo(client, monkeypatch):
    main, api = client
    _r2(main, monkeypatch, url=None)
    res = api.get("/media/s1/optimized/img_000.jpg", follow_redirects=False)
    assert res.status_code == 503, f"answered {res.status_code}: {res.text[:160]}"


def test_no_object_store_and_no_local_file_is_still_missing(client, monkeypatch):
    """The real 404: nowhere left to look."""
    main, api = client
    _r2(main, monkeypatch, enabled=False)
    res = api.get("/media/s1/optimized/img_000.jpg", follow_redirects=False)
    assert res.status_code == 404


def test_a_signed_url_still_redirects(client, monkeypatch):
    main, api = client
    _r2(main, monkeypatch, url="https://r2.test/s1/img_000.jpg?sig=abc")
    res = api.get("/media/s1/optimized/img_000.jpg", follow_redirects=False)
    assert res.status_code in (302, 307)
    assert res.headers["location"].startswith("https://r2.test/")


def test_public_url_mode_signs_and_never_hands_out_the_public_url(
        client, monkeypatch):
    """This was `public_url_mode_never_signs_and_still_redirects`, and pinned
    the redirect to the bucket's public URL that ME-02 removes."""
    main, api = client
    _r2(main, monkeypatch, public=True,
        url="https://r2.test/s1/img_000.jpg?sig=abc")

    def no_public_url(key):
        raise AssertionError(f"a listing photo was given a public URL: {key}")

    monkeypatch.setattr(main.objstore, "public_url", no_public_url)
    res = api.get("/media/s1/optimized/img_000.jpg?v=abc123",
                  follow_redirects=False)
    assert res.status_code in (302, 307), res.text
    # Signed as it stands: nothing is bolted onto a presigned URL.
    assert res.headers["location"] == "https://r2.test/s1/img_000.jpg?sig=abc"


def test_a_local_file_still_wins(client, monkeypatch, tmp_path):
    main, api = client
    (tmp_path / "img_000.jpg").write_bytes(b"\xff\xd8\xff local")
    _r2(main, monkeypatch, url=None)
    res = api.get("/media/s1/optimized/img_000.jpg", follow_redirects=False)
    assert res.status_code == 200 and res.content == b"\xff\xd8\xff local"


def _no_public_url(key):
    raise AssertionError(f"a listing photo was given a public URL: {key}")


def _temporarily_unavailable(res):
    assert res.status_code == 503, f"answered {res.status_code}: {res.text[:160]}"
    assert res.headers.get("retry-after", "").isdigit()
    assert res.json()["code"] == "media_unavailable"


def test_a_bucket_that_is_down_for_now_is_not_a_missing_photo(client,
                                                               monkeypatch):
    main, api = client
    _r2(main, monkeypatch, enabled=False, configured=True)
    _temporarily_unavailable(
        api.get("/media/s1/optimized/img_000.jpg", follow_redirects=False))


def test_a_bucket_that_is_down_in_public_url_mode_is_not_a_missing_photo(
        client, monkeypatch):
    """The infrastructure audit suggested redirecting to the public URL here,
    since that needs no client. A listing photo has none any more (ME-02),
    so this is the same honest 503."""
    main, api = client
    _r2(main, monkeypatch, enabled=False, configured=True, public=True)
    monkeypatch.setattr(main.objstore, "public_url", _no_public_url)
    _temporarily_unavailable(
        api.get("/media/s1/optimized/img_000.jpg?v=abc123",
                follow_redirects=False))


def test_a_bucket_that_is_down_for_now_is_not_a_missing_video(client,
                                                               monkeypatch):
    main, api = client
    _r2(main, monkeypatch, enabled=False, configured=True)
    _temporarily_unavailable(
        api.get("/media/s1/video/video_0123456789abcdef.mp4",
                follow_redirects=False))


def test_no_object_store_and_no_local_video_is_still_missing(client,
                                                             monkeypatch):
    main, api = client
    _r2(main, monkeypatch, enabled=False)
    res = api.get("/media/s1/video/video_0123456789abcdef.mp4",
                  follow_redirects=False)
    assert res.status_code == 404
