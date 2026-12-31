"""A listing video plays, and seeks, for its owner at either of its addresses.

A <video> element asks for byte ranges. A player that gets the whole file
back instead of a 206 cannot seek, and Safari on iOS will not play it at
all. So both addresses of a video -- the plain one the web app uses with its
session cookie, `/media/<session>/video/<name>`, and the ticketed one the
iOS and Android shells use, `/media/t/<ticket>/<session>/video/<name>` --
must answer a range with 206 and the right Content-Range, and call the file
video/mp4 whatever it was uploaded as. That is the server's half of ME-07 in
the media audit; the player and the URL it is given are the app's.

A range is not a way around the owner check either: another seller's or a
stranger's range request is the same 404 as their whole-file request.
"""
from __future__ import annotations

import secrets
import uuid

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402

from backend import config, main, ratelimit, storage  # noqa: E402
from backend.services import media_access  # noqa: E402

# Not a playable MP4 -- nothing here decodes it -- but long enough to cut.
MP4 = b"\x00\x00\x00\x18ftypmp42" + bytes(range(256)) * 16


def _sign_up(client: TestClient, email: str) -> str:
    res = client.post("/api/auth/signup",
                      json={"email": email, "password": "a-long-passphrase"})
    assert res.status_code < 400, res.text
    return res.json()["user"]["id"]


@pytest.fixture
def shop(dbmod, monkeypatch, tmp_path):
    """Alice with a draft that has a video, Bob with an account of his own,
    and a caller with neither; the switch at enforce."""
    monkeypatch.setattr(config, "SESSIONS_DIR", tmp_path / "sessions")
    monkeypatch.setattr(config, "MEDIA_ACCESS_MODE", "enforce")
    media_access.reset_caches()
    ratelimit.reset()
    alice, bob, nobody = (TestClient(main.app), TestClient(main.app),
                          TestClient(main.app))
    alice_id = _sign_up(alice, "alice@example.com")
    _sign_up(bob, "bob@example.com")
    sid = uuid.uuid4().hex
    video = f"video_{secrets.token_hex(8)}.mp4"
    (storage.video_dir(sid) / video).write_bytes(MP4)
    assert dbmod.upsert_listing(sid, {"title": "Denim jacket",
                                      "videos": [{"file": video}]},
                                status="draft", user_id=alice_id)
    ticket = alice.get("/api/media-ticket").json()["path_prefix"]
    yield {"alice": alice, "bob": bob, "nobody": nobody,
           "plain": f"/media/{sid}/video/{video}",
           "ticket": f"{ticket}/{sid}/video/{video}"}
    media_access.reset_caches()


@pytest.mark.parametrize("address", ["plain", "ticket"])
def test_the_whole_video_is_served_as_mp4(shop, address):
    res = shop["alice"].get(shop[address])
    assert res.status_code == 200, res.text
    assert res.content == MP4
    assert res.headers["content-type"] == "video/mp4"
    assert res.headers["accept-ranges"] == "bytes"
    assert res.headers["cache-control"] == "private, no-cache"


@pytest.mark.parametrize("address", ["plain", "ticket"])
@pytest.mark.parametrize("asked, start, end", [
    ("bytes=0-99", 0, 99),            # the first look at the header
    ("bytes=100-", 100, len(MP4) - 1),  # seeking forward: the rest
    ("bytes=-64", len(MP4) - 64, len(MP4) - 1),  # the index at the end
])
def test_a_range_gets_a_206_with_just_those_bytes(shop, address, asked,
                                                  start, end):
    res = shop["alice"].get(shop[address], headers={"Range": asked})
    assert res.status_code == 206, res.text
    assert res.content == MP4[start:end + 1]
    assert res.headers["content-range"] == f"bytes {start}-{end}/{len(MP4)}"
    assert res.headers["content-type"] == "video/mp4"
    assert res.headers["cache-control"] == "private, no-cache"


@pytest.mark.parametrize("address", ["plain", "ticket"])
def test_a_range_past_the_end_is_refused_as_one(shop, address):
    res = shop["alice"].get(shop[address],
                            headers={"Range": f"bytes={len(MP4) + 10}-"})
    assert res.status_code == 416
    assert res.headers["content-range"] == f"bytes */{len(MP4)}"


@pytest.mark.parametrize("who", ["bob", "nobody"])
def test_a_range_is_no_way_around_the_owner_check(shop, who):
    whole = shop[who].get(shop["plain"])
    part = shop[who].get(shop["plain"], headers={"Range": "bytes=0-99"})
    assert whole.status_code == part.status_code == 404
    assert part.content == whole.content
    assert "content-range" not in part.headers
