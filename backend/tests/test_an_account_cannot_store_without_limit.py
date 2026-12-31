"""An account cannot store without limit, and can see how much it keeps.

Every limit on storage was per request or per listing: forty photos an
upload, one 150MB video a listing. Nothing bounded how many listings one
account could create, each with its video, and the bucket's bill was the only
backstop. The numbers below are counts the database already keeps, so the
check needs no bookkeeping of its own: how many listings the account has
(Shop Mode scans, which the seller never sees, are not counted) and how many
videos its listings hold, against config.ACCOUNT_MAX_LISTINGS and
config.ACCOUNT_MAX_VIDEOS -- the owner's numbers, 0 for none.

services.workload.storage_refusal is the check an upload route makes before
it stores anything: None to go ahead, or the 409 body to answer with, code
"storage_limit" and a sentence that says what to delete. The account summary
reports the same usage, so the limit is never a surprise.
"""
from __future__ import annotations

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402

from backend import config, errors, main, ratelimit  # noqa: E402

PASSPHRASE = "a long and memorable passphrase for quota tests"


@pytest.fixture()
def seller(dbmod, monkeypatch):
    monkeypatch.setattr(main, "db", dbmod)
    monkeypatch.setattr(config, "ACCOUNT_MAX_LISTINGS", 3, raising=False)
    monkeypatch.setattr(config, "ACCOUNT_MAX_VIDEOS", 2, raising=False)
    ratelimit.reset()
    client = TestClient(main.app)
    r = client.post("/api/auth/signup",
                    json={"email": "quota@example.com", "password": PASSPHRASE})
    assert r.status_code < 400, r.text
    uid = dbmod.get_user_by_email("quota@example.com")["id"]
    return client, dbmod, uid


def _listing(dbmod, uid, lid, videos=0, status="draft", imported=0):
    """A listing row with `videos` videos as the video route stores them (a
    file of ours) and `imported` as an eBay import brings them in (eBay's id,
    no file)."""
    data = {"title": lid,
            "videos": [{"file": f"video_{i}.mp4", "size": 1_000_000,
                        "status": "", "message": "", "ebay_video_id": ""}
                       for i in range(videos)]
            + [{"ebay_video_id": f"ebay-video-{lid}-{i}", "status": "LIVE"}
               for i in range(imported)]}
    assert dbmod.upsert_listing(lid, data, status=status, user_id=uid)


def _workload():
    from backend.services import workload
    return workload


def test_an_account_under_its_limits_may_add_more(seller):
    _client, dbmod, uid = seller
    _listing(dbmod, uid, "a", videos=1)
    _listing(dbmod, uid, "b")
    assert _workload().storage_refusal(uid, listings=1) is None
    assert _workload().storage_refusal(uid, videos=1) is None


def test_a_listing_past_the_limit_is_refused_with_a_sentence(seller):
    _client, dbmod, uid = seller
    for lid in ("a", "b", "c"):
        _listing(dbmod, uid, lid)
    refusal = _workload().storage_refusal(uid, listings=1)
    assert refusal["code"] == "storage_limit"
    assert "3" in refusal["detail"] and "Delete" in refusal["detail"]
    assert "ACCOUNT_MAX" not in refusal["detail"]
    assert refusal["usage"] == {"listings": 3, "listings_limit": 3,
                                "videos": 0, "videos_limit": 2}
    # Adding photos to a listing it already has adds no listing.
    assert _workload().storage_refusal(uid) is None


def test_a_video_past_the_limit_is_refused(seller):
    _client, dbmod, uid = seller
    _listing(dbmod, uid, "a", videos=1)
    _listing(dbmod, uid, "b", videos=1, status="published")
    refusal = _workload().storage_refusal(uid, videos=1)
    assert refusal["code"] == "storage_limit"
    assert "video" in refusal["detail"]
    assert _workload().storage_refusal(uid, listings=1) is None


def test_a_listing_check_does_not_read_the_videos(seller, monkeypatch):
    """Every upload is to ask this. The video count reads the videos of
    every listing the account has (on Postgres, every listing's document is
    parsed to find them); a check for one more listing needs the listing
    count alone. The refusal still reports the whole usage."""
    _client, dbmod, uid = seller
    _listing(dbmod, uid, "a", videos=1)
    counted: list[str] = []
    real = dbmod.count_listing_videos
    monkeypatch.setattr(dbmod, "count_listing_videos",
                        lambda user_id: counted.append(user_id) or real(user_id))

    assert _workload().storage_refusal(uid, listings=1) is None
    assert counted == [], "a listing upload's check counted the videos"

    for lid in ("b", "c"):
        _listing(dbmod, uid, lid)
    refusal = _workload().storage_refusal(uid, listings=1)
    assert refusal["usage"] == {"listings": 3, "listings_limit": 3,
                                "videos": 1, "videos_limit": 2}


def test_only_the_accounts_own_rows_count(seller):
    _client, dbmod, uid = seller
    other = dbmod.create_user("other-id", "someone-else@example.com", "x" * 60)
    for lid in ("t1", "t2", "t3", "t4"):
        _listing(dbmod, other["id"], lid, videos=1)
    _listing(dbmod, uid, "mine")
    assert _workload().storage_refusal(uid, listings=1, videos=1) is None
    assert dbmod.count_listing_videos(uid) == 0
    assert dbmod.count_listing_videos(other["id"]) == 4


def test_a_video_imported_from_ebay_is_not_counted(seller):
    """An import brings in the videos a listing already has on eBay, by id
    alone: this app never held their bytes. They are not the account's to
    keep, so they neither fill its limit nor show in what it keeps."""
    client, dbmod, uid = seller
    _listing(dbmod, uid, "imported-1", imported=1)
    _listing(dbmod, uid, "imported-2", imported=1)
    _listing(dbmod, uid, "mine", videos=1)

    assert dbmod.count_listing_videos(uid) == 1
    assert _workload().storage_refusal(uid, videos=1) is None
    assert client.get("/api/account/summary").json()["storage"]["videos"] == 1


def test_shop_mode_scans_do_not_count(seller):
    """A scan is a row the seller never sees and cannot delete from the
    grid; counting it would refuse them with nothing they can act on."""
    _client, dbmod, uid = seller
    for lid in ("s1", "s2", "s3", "s4"):
        _listing(dbmod, uid, lid, status=dbmod.SCANNED)
    assert _workload().storage_refusal(uid, listings=1) is None


def test_a_limit_of_zero_means_none(seller, monkeypatch):
    _client, dbmod, uid = seller
    monkeypatch.setattr(config, "ACCOUNT_MAX_LISTINGS", 0)
    monkeypatch.setattr(config, "ACCOUNT_MAX_VIDEOS", 0)
    for lid in ("a", "b", "c", "d"):
        _listing(dbmod, uid, lid, videos=1)
    assert _workload().storage_refusal(uid, listings=5, videos=5) is None
    usage = _workload().account_usage(uid)
    assert usage["listings_limit"] is None and usage["videos_limit"] is None


def test_without_an_account_there_is_nothing_to_count(seller):
    assert _workload().storage_refusal("", listings=1) is None
    assert _workload().account_usage("") is None


def test_a_count_that_cannot_be_read_does_not_refuse(seller, monkeypatch):
    """A database that cannot count fails the upload's own writes anyway;
    refusing every upload during a read blip would be worse."""
    _client, dbmod, uid = seller

    def _down(*a, **k):
        raise errors.StorageUnavailable("down")

    monkeypatch.setattr(dbmod, "count_listings", _down)
    assert _workload().storage_refusal(uid, listings=1) is None
    assert _workload().account_usage(uid) is None


def test_counting_videos_raises_rather_than_answering_zero(seller, monkeypatch):
    _client, dbmod, uid = seller

    def _down():
        raise RuntimeError("database unreachable")

    monkeypatch.setattr(dbmod, "_get_engine", _down)
    with pytest.raises(errors.StorageUnavailable):
        dbmod.count_listing_videos(uid)


def test_the_account_summary_shows_what_is_kept(seller):
    client, dbmod, uid = seller
    _listing(dbmod, uid, "a", videos=1)
    _listing(dbmod, uid, "b")
    body = client.get("/api/account/summary").json()
    assert body["storage"] == {"listings": 2, "listings_limit": 3,
                               "videos": 1, "videos_limit": 2}
    # What was there before is unchanged.
    assert body["listings"] == 2 and body["counted"] is True


def test_the_summary_says_unknown_rather_than_zero(seller, monkeypatch):
    client, dbmod, uid = seller

    def _down(*a, **k):
        raise errors.StorageUnavailable("down")

    monkeypatch.setattr(dbmod, "count_listing_videos", _down, raising=False)
    body = client.get("/api/account/summary").json()
    assert body["storage"] is None
