"""A price the seller types on an item's row at the review step is its price.

The review step shows each item with one price (Google's), and the seller can
change it right there before anything is drafted. A price the seller TYPES is
theirs: the passes that price a draft — Google's floor, the eBay comps, the
retail-tag floor — each only raise, and none of them may run over a number the
seller chose. So:

  * the notes endpoint takes `prices` beside `notes`, keyed the same way, and
    drops anything that is not a price for an item this job has;
  * they are mirrored on the job and handed to the drafting run, so a deploy
    between the answer and the last draft still prices as the seller said;
  * each item's price is saved beside its notes, and the draft goes out at
    exactly that number;
  * an item whose price was left alone is priced the usual way.
"""
from __future__ import annotations

import pytest

pytest.importorskip("PIL")
pytest.importorskip("fastapi")

from PIL import Image  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from backend import config, main, storage  # noqa: E402
from backend.models import Listing  # noqa: E402
from backend.services import jobstore  # noqa: E402


def _photos(dir_, n, prefix="src"):
    dir_.mkdir(parents=True, exist_ok=True)
    for i in range(n):
        Image.new("RGB", (60, 60), (240, 240, 240)).save(
            dir_ / f"{prefix}_{i:03d}.jpg", "JPEG")


@pytest.fixture(autouse=True)
def _own_data_dir(monkeypatch, tmp_path):
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    jobstore.reset()
    yield
    for job_id in list(jobstore._JOBS):
        jobstore.update(job_id, done=True)
    jobstore.reset()


@pytest.fixture(autouse=True)
def _no_bucket(monkeypatch):
    monkeypatch.setattr(main.objstore, "upload_optimized", lambda *a, **k: None)


@pytest.fixture
def paused_batch(monkeypatch):
    """A real batch run to the review step, grouped into two items."""
    monkeypatch.setattr(main.images, "thumb_jpeg", lambda p: b"jpeg")
    monkeypatch.setattr(main.claude_ai, "group_photos", lambda thumbs, **kw: {
        "groups": [{"name": "a blue polo", "indices": [0, 1]},
                   {"name": "a lacoste polo", "indices": [2, 3]}]})
    monkeypatch.setattr(main.deps, "uid", lambda request: "owner")
    staging = storage.new_session_id()
    _photos(storage.original_dir(staging), 4)
    job = "job-1"
    jobstore.register(job, {"id": job, "phase": "uploading", "done": False,
                            "error": None, "items": [],
                            "_staging_id": staging}, uid="owner")
    main._run_bulk_job(job, staging, False, "owner")
    return job


def test_the_typed_prices_reach_the_drafting_run(paused_batch, monkeypatch):
    started = []
    monkeypatch.setattr(main, "_run_bulk_job",
                        lambda *a, **k: started.append(k.get("item_prices")))

    resp = TestClient(main.app).post(
        f"/api/bulk/notes/{paused_batch}",
        json={"notes": {}, "prices": {"0": 42.5, "1": 19.999}})

    assert resp.status_code == 200, resp.text
    assert started == [{0: 42.5, 1: 20.0}]
    # Mirrored, so a restart before the last draft still has them.
    assert jobstore.internal(paused_batch, "owner")["_item_prices"] == {
        "0": 42.5, "1": 20.0}


def test_what_is_not_a_price_for_this_job_is_dropped(paused_batch, monkeypatch):
    started = []
    monkeypatch.setattr(main, "_run_bulk_job",
                        lambda *a, **k: started.append(k.get("item_prices")))

    resp = TestClient(main.app).post(
        f"/api/bulk/notes/{paused_batch}",
        json={"notes": {}, "prices": {"0": -3, "1": 0, "7": 10.0, "x": 5.0}})

    assert resp.status_code == 200, resp.text
    # None typed that counts: the run starts exactly as it always has.
    assert started == [None]


def test_a_price_past_the_ceiling_is_a_slip_not_a_price(paused_batch, monkeypatch):
    started = []
    monkeypatch.setattr(main, "_run_bulk_job",
                        lambda *a, **k: started.append(k.get("item_prices")))

    TestClient(main.app).post(
        f"/api/bulk/notes/{paused_batch}",
        json={"prices": {"0": main._SELLER_PRICE_MAX + 1, "1": 4999.0}})

    assert started == [{1: 4999.0}]


def test_a_restart_carries_the_typed_prices_back_to_integer_keys():
    record = {"_item_prices": {"0": 42.5, "2": "19.99", "x": 1.0, "3": -1}}
    assert main._mirrored_item_prices(record) == {0: 42.5, 2: 19.99}
    assert main._mirrored_item_prices({}) == {}


def test_the_typed_price_is_saved_beside_the_notes():
    sid = storage.new_session_id()
    storage.save_item_price(sid, 42.5)
    assert storage.load_item_price(sid) == 42.5
    storage.save_item_price(sid, None)
    assert storage.load_item_price(sid) is None


# --- the draft ---------------------------------------------------------------

GOOGLE = {"status": "done", "identified": "Pyrex Butterprint 403",
          "brand": "Pyrex", "summary": "A bowl.", "used_low": 40.0,
          "used_high": 60.0}


def test_the_draft_goes_out_at_exactly_the_typed_price(monkeypatch):
    monkeypatch.setattr(main, "_price_against_comps", lambda *a, **k: pytest.fail(
        "the comps were asked to price an item the seller had priced"))
    listing = Listing(title="A bowl", price=12.0, condition="USED_EXCELLENT",
                      images=["img_000.jpg"])

    main._price_draft(listing, GOOGLE, uid=None, seller_price=34.5)

    # Under Google's $59.99, and still the seller's: nothing raises it.
    assert listing.price == 34.5
    # Google's brand still lands; only the price is the seller's.
    assert listing.brand == "Pyrex"


def test_a_new_item_with_a_tag_keeps_the_typed_price_too(monkeypatch):
    monkeypatch.setattr(main, "_price_against_comps", lambda *a, **k: None)
    listing = Listing(title="A shirt", price=None, condition="NEW",
                      retail_price=130.0, images=["img_000.jpg"])

    main._price_draft(listing, None, uid=None, seller_price=25.0)

    assert listing.price == 25.0
    assert not any("Confirm the price" in m for m in (listing.missing_info or []))


def test_an_item_left_alone_is_priced_the_usual_way(monkeypatch):
    monkeypatch.setattr(main, "_price_against_comps", lambda *a, **k: None)
    listing = Listing(title="A bowl", price=12.0, condition="USED_EXCELLENT",
                      images=["img_000.jpg"])

    main._price_draft(listing, GOOGLE, uid=None, seller_price=None)

    assert listing.price == 59.99
