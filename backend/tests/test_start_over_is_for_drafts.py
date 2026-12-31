"""Start over redrafts a draft, and nothing else.

"Start over" (and Shop Mode's scan) throws the listing's text away and
writes a fresh AI draft from its photos, as a draft. Only the dashboard kept
it to drafts: the routes checked the owner and nothing more, so a request at
a published listing answered 200 and the listing came back a draft with no
eBay id -- the next publish then created a second live listing for the same
item. The job also wrote its redraft over whatever the row had become while
the AI was working, so a publish that landed during those seconds was undone
the same way, with what the seller paid for the item gone with it.

Now both routes refuse a listing that is live, sold, ended or in the
inventory with 409 `not_a_draft` before anything is charged or started, and
the job writes its draft only while the listing is still a draft: if it
became something else meanwhile, the job ends with a plain sentence, writes
nothing and gives the charge back. A draft, a scan and a fresh upload with
no row yet are redrafted exactly as before.
"""
from __future__ import annotations

import io

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402

from backend import main, objstore, ratelimit, storage  # noqa: E402
from backend.models import IdentifyResult, Listing  # noqa: E402

EBAY_ID = "110000000999"


def _photo(session_id: str) -> None:
    from PIL import Image

    folder = storage.optimized_dir(session_id)
    folder.mkdir(parents=True, exist_ok=True)
    buf = io.BytesIO()
    Image.new("RGB", (64, 64), (200, 40, 40)).save(buf, "JPEG")
    (folder / "img_000.jpg").write_bytes(buf.getvalue())


def _draft(**over) -> dict:
    doc = Listing(title="Pyrex mixing bowl", description="A bowl.", price=12.0,
                  quantity=1, images=["img_000.jpg"],
                  purchase_price=2.5).model_dump()
    doc.update(over)
    return doc


def _live(doc: dict) -> dict:
    return {**doc, "ebay_listing_id": EBAY_ID, "source": "ebay",
            "sku": "qf-1",
            "marketplaces": {"ebay": {"status": "published",
                                      "listing_id": EBAY_ID}}}


@pytest.fixture()
def shop(dbmod, monkeypatch, tmp_path):
    monkeypatch.setattr(main, "db", dbmod)
    monkeypatch.setattr(main.config, "SESSIONS_DIR", tmp_path / "sessions")
    ratelimit.reset()
    monkeypatch.setattr(objstore, "upload_optimized", lambda *a, **k: None)
    monkeypatch.setattr(objstore, "restore", lambda key, path: False)
    monkeypatch.setattr(main.config, "vision_ready", lambda: True)
    monkeypatch.setattr(main.config, "anthropic_ready", lambda: True)

    # Everything in the drafting chain after the model's answer, silenced:
    # what is under test is where the answer is written.
    for name in ("_assign_store_category", "_lookup_artwork",
                 "_research_draft", "_resolve_category_after_research",
                 "_price_draft", "_show_auto_promote", "_resolve_category"):
        monkeypatch.setattr(main, name, lambda *a, **k: None)
    monkeypatch.setattr(main, "_google_for_draft", lambda *a, **k: None)
    monkeypatch.setattr(main, "_lookup_kwarg", lambda google: {})
    monkeypatch.setattr(main, "_enrich_listing", lambda *a, **k: 0)
    monkeypatch.setattr(main, "_fill_what_is_left", lambda *a, **k: None)
    monkeypatch.setattr(main, "_auto_promote_settings",
                        lambda uid: (False, None))

    refunds: list = []
    monkeypatch.setattr(main.tokens, "refund", lambda spent: refunds.append(spent))

    client = TestClient(main.app, raise_server_exceptions=False)
    assert client.post("/api/auth/signup",
                       json={"email": "seller@example.com",
                             "password": "a-long-passphrase"}).status_code < 400
    uid = dbmod.get_user_by_email("seller@example.com")["id"]
    return {"client": client, "uid": uid, "db": dbmod, "refunds": refunds}


def _redraft(names, title="AI redraft of the bowl"):
    return IdentifyResult(
        listing=Listing(title=title, description="x", price=9.0,
                        images=list(names)),
        confidence="high")


def _run_job(session_id: str, uid: str, spent=None) -> dict:
    job_id = storage.new_session_id()
    main._register_bulk_job(job_id, {"id": job_id, "kind": "identify",
                                     "done": False, "error": None,
                                     "result": None}, uid=uid)
    main._run_identify_job(job_id, session_id, uid, spent, None)
    return main.jobstore.internal(job_id, uid) or {}


# --- the routes ------------------------------------------------------------

STICKY = ("published", "live", "ended", "sold", "unlisted")


@pytest.mark.parametrize("status", STICKY)
def test_start_over_refuses_a_listing_that_is_not_a_draft(shop, monkeypatch,
                                                         status):
    db, uid = shop["db"], shop["uid"]
    sid = storage.new_session_id()
    _photo(sid)
    stored = _live(_draft())
    assert db.upsert_listing(sid, stored, status=status, user_id=uid)
    started: list = []
    monkeypatch.setattr(main, "_start_identify_job",
                        lambda *a, **k: started.append(a) or "job")
    charged: list = []
    monkeypatch.setattr(main.deps, "charge_ai",
                        lambda *a, **k: charged.append(a) or None)

    r = shop["client"].post(f"/api/identify-async/{sid}")

    assert r.status_code == 409, r.text
    body = r.json()
    assert body["code"] == "not_a_draft"
    assert isinstance(body["detail"], str) and "draft" in body["detail"]
    assert started == [] and charged == []
    row = db.get_listing(sid)
    assert row["status"] == status
    assert row["listing"]["ebay_listing_id"] == EBAY_ID


@pytest.mark.parametrize("status", STICKY)
def test_a_scan_refuses_a_listing_that_is_not_a_draft(shop, monkeypatch,
                                                     status):
    db, uid = shop["db"], shop["uid"]
    sid = storage.new_session_id()
    _photo(sid)
    assert db.upsert_listing(sid, _live(_draft()), status=status, user_id=uid)
    asked: list = []
    monkeypatch.setattr(main.claude_ai, "identify",
                        lambda *a, **k: asked.append(a) or _redraft(["img_000.jpg"]))

    r = shop["client"].post(f"/api/identify/{sid}")

    assert r.status_code == 409, r.text
    assert r.json()["code"] == "not_a_draft"
    assert asked == []
    row = db.get_listing(sid)
    assert row["status"] == status
    assert row["listing"]["title"] == "Pyrex mixing bowl"


@pytest.mark.parametrize("status", ("draft", "dry_run", "scanned", None))
def test_a_draft_a_scan_and_a_fresh_upload_still_start_over(shop, monkeypatch,
                                                           status):
    db, uid = shop["db"], shop["uid"]
    sid = storage.new_session_id()
    _photo(sid)
    if status:
        assert db.upsert_listing(sid, _draft(), status=status, user_id=uid)
    started: list = []
    monkeypatch.setattr(main, "_start_identify_job",
                        lambda *a, **k: started.append(a) or "job-1")

    r = shop["client"].post(f"/api/identify-async/{sid}")

    assert r.status_code == 200, r.text
    assert r.json() == {"job_id": "job-1"}
    assert len(started) == 1


# --- the job ---------------------------------------------------------------

def test_a_publish_during_the_redraft_is_not_undone(shop, monkeypatch):
    db, uid = shop["db"], shop["uid"]
    sid = storage.new_session_id()
    _photo(sid)
    assert db.upsert_listing(sid, _draft(), status="draft", user_id=uid)

    def identify(paths, names, **_kw):
        # The seller publishes from another device while the AI works.
        current = db.get_listing(sid)["listing"]
        assert db.upsert_listing(sid, _live(current), status="published",
                                 user_id=uid)
        return _redraft(names)
    monkeypatch.setattr(main.claude_ai, "identify", identify)

    spent = {"receipt": "identify"}
    job = _run_job(sid, uid, spent)

    row = db.get_listing(sid)
    assert row["status"] == "published"
    assert row["listing"]["ebay_listing_id"] == EBAY_ID
    assert row["listing"]["marketplaces"]["ebay"]["listing_id"] == EBAY_ID
    assert row["listing"]["title"] == "Pyrex mixing bowl"
    assert row["listing"]["purchase_price"] == 2.5
    # The on-disk copy is not the redraft either.
    on_disk = storage.load_listing(sid) or {}
    assert on_disk.get("title") != "AI redraft of the bowl"
    assert job.get("done") is True
    assert job.get("error") and "live" in job["error"]
    assert not job.get("result")
    assert shop["refunds"] == [spent]


def test_a_sale_during_the_redraft_is_not_undone(shop, monkeypatch):
    db, uid = shop["db"], shop["uid"]
    sid = storage.new_session_id()
    _photo(sid)
    assert db.upsert_listing(sid, _draft(), status="draft", user_id=uid)

    def identify(paths, names, **_kw):
        # Published and sold while the AI works: the job judges the row as
        # it is at the write, not as it was when the job started.
        current = db.get_listing(sid)["listing"]
        assert db.upsert_listing(sid, {**_live(current), "sold_quantity": 1},
                                 status="sold", user_id=uid)
        return _redraft(names)
    monkeypatch.setattr(main.claude_ai, "identify", identify)

    job = _run_job(sid, uid)

    row = db.get_listing(sid)
    assert row["status"] == "sold"
    assert row["listing"]["sold_quantity"] == 1
    assert "sold" in (job.get("error") or "")


def test_start_over_on_a_draft_still_writes_the_new_draft(shop, monkeypatch):
    db, uid = shop["db"], shop["uid"]
    sid = storage.new_session_id()
    _photo(sid)
    assert db.upsert_listing(sid, _draft(), status="draft", user_id=uid)
    monkeypatch.setattr(main.claude_ai, "identify",
                        lambda paths, names, **_kw: _redraft(names))

    job = _run_job(sid, uid, {"receipt": "identify"})

    assert not job.get("error"), job.get("error")
    row = db.get_listing(sid)
    assert row["status"] == "draft"
    assert row["listing"]["title"] == "AI redraft of the bowl"
    assert (storage.load_listing(sid) or {}).get("title") == "AI redraft of the bowl"
    assert job["result"]["listing"]["title"] == "AI redraft of the bowl"
    assert shop["refunds"] == []


def test_a_fresh_upload_gets_its_first_draft(shop, monkeypatch):
    db, uid = shop["db"], shop["uid"]
    sid = storage.new_session_id()
    _photo(sid)
    monkeypatch.setattr(main.claude_ai, "identify",
                        lambda paths, names, **_kw: _redraft(names))

    job = _run_job(sid, uid)

    assert not job.get("error"), job.get("error")
    row = db.get_listing(sid)
    assert row["status"] == "draft" and row["user_id"] == uid
    assert row["listing"]["title"] == "AI redraft of the bowl"


def test_a_scan_that_went_live_meanwhile_is_not_undone(shop, monkeypatch):
    db, uid = shop["db"], shop["uid"]
    sid = storage.new_session_id()
    _photo(sid)
    assert db.upsert_listing(sid, _draft(), status="draft", user_id=uid)

    def identify(paths, names, **_kw):
        current = db.get_listing(sid)["listing"]
        assert db.upsert_listing(sid, _live(current), status="published",
                                 user_id=uid)
        return _redraft(names)
    monkeypatch.setattr(main.claude_ai, "identify", identify)

    r = shop["client"].post(f"/api/identify/{sid}")

    assert r.status_code == 409, r.text
    assert r.json()["code"] == "not_a_draft"
    row = db.get_listing(sid)
    assert row["status"] == "published"
    assert row["listing"]["ebay_listing_id"] == EBAY_ID
