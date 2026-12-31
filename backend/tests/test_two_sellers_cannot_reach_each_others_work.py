"""Two sellers on one server: neither can read, change or remove the other's work.

The routes that take a listing, a session, a job, a notification or a
reference link -- in their path or in their body -- are called by a second
signed-in seller (Bob) and by a logged-out caller, against the first
seller's (Alice's) draft, her live listing, her photos, her background job,
her notifications and her reference links. Each answer must be a refusal or
must leave Alice's work out of it, and afterwards Alice's records are
exactly what they were: same revision, same document, same owner, the same
bytes on disk, the same job -- and nothing of hers was handed to a
background run.

The AST scan in test_every_scoped_route_checks_the_owner.py says each route
HAS an ownership check; this says the check works, with two real accounts
and a real database.
"""
from __future__ import annotations

import hashlib
import io
import uuid

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402
from PIL import Image  # noqa: E402

from backend import main, objstore, ratelimit, storage  # noqa: E402
from backend.models import Listing  # noqa: E402
from backend.services import jobstore  # noqa: E402

TITLE = "Alice's brass lamp"
ITEM = "110000000777"


def _jpeg(colour: str = "white") -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (64, 64), colour).save(buf, "JPEG")
    return buf.getvalue()


# Alice's photo is red and everybody else's is white, so an answer carrying
# her photo's bytes is told apart from one carrying the caller's own.
ALICES_PHOTO = _jpeg("red")


def _png() -> bytes:
    buf = io.BytesIO()
    Image.new("L", (64, 64), 255).save(buf, "PNG")
    return buf.getvalue()


def _signup(email: str) -> TestClient:
    client = TestClient(main.app, raise_server_exceptions=False)
    r = client.post("/api/auth/signup",
                    json={"email": email, "password": "a-long-passphrase"})
    assert r.status_code < 400, r.text
    return client


@pytest.fixture()
def world(dbmod, monkeypatch, tmp_path):
    monkeypatch.setattr(main, "db", dbmod)
    monkeypatch.setattr(main.config, "SESSIONS_DIR", tmp_path / "sessions")
    ratelimit.reset()
    monkeypatch.setattr(objstore, "upload_optimized", lambda *a, **k: None)
    monkeypatch.setattr(main.deps, "in_background", lambda *a, **k: None)
    # A request that got past the owner check would reach these; none may.
    monkeypatch.setattr(main.config, "anthropic_ready", lambda: True)

    def _never(*_a, **_k):
        raise AssertionError("reached work on another seller's listing")

    # Nothing here may leave the machine, even if a check regresses: the AI
    # and Google calls behind start-over, refine and fill-in are stubbed out.
    for name in ("identify", "refine", "fill_aspects"):
        monkeypatch.setattr(main.claude_ai, name, _never)
    monkeypatch.setattr(main, "_google_for_draft", lambda *a, **k: None)
    monkeypatch.setattr(main, "_run_upload_more_job", _never)
    # Every signed-in caller has a connected (fake) eBay account and Etsy
    # shop of their OWN, so the bulk and marketplace routes get past
    # "connect first" and as far as reading the ids they were sent. Nothing
    # can reach eBay or Etsy: conftest refuses every real HTTP request.
    monkeypatch.setattr(main.deps, "ebay_creds_for", lambda request: (
        {"access_token": "fake", "_uid": main.deps.uid(request)}
        if main.deps.uid(request) else None))
    monkeypatch.setattr(main, "_etsy_provider_for", lambda request: (
        None, main.deps.signed_in_uid(request), {"access_token": "fake"}))
    monkeypatch.setattr(main, "_store_categories",
                        lambda *a, **k: [{"id": "1", "name": "Shelf"}])
    real_get = main.marketplaces.get
    other = _OtherShop(_never)
    monkeypatch.setattr(main.marketplaces, "get", lambda key: (
        other if key in (other.key, "etsy") else real_get(key)))
    monkeypatch.setattr(main.config, "etsy_oauth_ready", lambda: True)
    monkeypatch.setattr(main.etsy_service, "suggest_taxonomy", _never)
    # The bulk runs hand their records to a background job; what each was
    # handed is kept, so the test can say none of it was Alice's.
    handed: list = []
    for runner in ("_run_end_and_relist_job", "_run_end_listings_job",
                   "_run_enrich_job", "_run_lower_prices_job",
                   "_run_move_store_category_job", "_run_send_offers_job"):
        monkeypatch.setattr(main, runner,
                            lambda *a, _handed=handed, **k: _handed.append(a))

    alice = _signup("alice@example.com")
    bob = _signup("bob@example.com")
    nobody = TestClient(main.app, raise_server_exceptions=False)
    a_id = dbmod.get_user_by_email("alice@example.com")["id"]
    b_id = dbmod.get_user_by_email("bob@example.com")["id"]

    def _draft(owner, title, status="draft", **over):
        sid = storage.new_session_id()
        opt = storage.optimized_dir(sid)
        opt.mkdir(parents=True, exist_ok=True)
        (opt / "img_000.jpg").write_bytes(
            ALICES_PHOTO if owner == a_id else _jpeg())
        doc = Listing(title=title, price=30.0, images=["img_000.jpg"],
                      **over).model_dump()
        assert dbmod.upsert_listing(sid, doc, status=status, user_id=owner)
        return sid

    draft = _draft(a_id, TITLE)
    live = _draft(a_id, TITLE, status="published", ebay_listing_id=ITEM,
                  source="ebay")
    bobs = _draft(b_id, "Bob's own lamp")
    job = uuid.uuid4().hex
    jobstore.register(job, {
        "status": "processing", "phase": "awaiting_notes", "total": 2,
        "done": 0, "items": [{"session_id": draft, "title": TITLE}],
        "pending_items": [{"photos": [f"/media/{draft}/optimized/img_000.jpg"]}],
    }, uid=a_id)
    note = dbmod.add_notification(a_id, "sold", TITLE, listing_id=live,
                                  dedupe_key=f"sold:{live}")
    kid = dbmod.expert_knowledge_add(
        "general", "https://example.com/guide", "Alice's own note",
        scope="account", account_id=a_id, added_by=a_id)
    return {"alice": alice, "bob": bob, "nobody": nobody, "db": dbmod,
            "a_id": a_id, "b_id": b_id, "draft": draft, "live": live,
            "bobs": bobs, "job": job, "note": note, "kid": kid,
            "mp": monkeypatch, "handed": handed}


class _OtherShop:
    """A marketplace that is not eBay, for the generic end route. Ending a
    listing there is work that must never start for a caller who does not
    own it."""
    key = "othershop"
    label = "Other Shop"

    def __init__(self, never):
        self.end = never

    def creds_for(self, uid):
        return {"token": "fake"} if uid else None


def _doc(world, sid):
    return Listing(**world["db"].get_listing(sid)["listing"]).model_dump()


def _state(world) -> dict:
    """Everything of Alice's an attack could touch."""
    db = world["db"]
    out = {}
    for key in ("draft", "live"):
        rec = db.get_listing(world[key]) or {}
        folder = storage.session_dir(world[key])
        out[key] = (rec.get("rev"), rec.get("status"), rec.get("user_id"),
                    rec.get("listing"),
                    # Every file of the listing's, by content: an edit that
                    # rewrote a photo in place keeps its name.
                    sorted((str(f.relative_to(folder)),
                            hashlib.sha256(f.read_bytes()).hexdigest())
                           for f in folder.rglob("*") if f.is_file()))
    job = jobstore.internal(world["job"], world["a_id"]) or {}
    out["job"] = (job.get("status"), job.get("phase"), repr(job.get("items")),
                  repr(job.get("pending_items")))
    out["note"] = [(n["id"], n.get("read") or n.get("read_at"))
                   for n in db.list_notifications(world["a_id"], limit=50)]
    out["reference"] = db.expert_knowledge_get(world["kid"])
    return out


class Form:
    """A multipart body: form fields, and the file fields sent as a PNG."""

    def __init__(self, fields: dict, *files: str):
        self.fields, self.files = fields, files


PHOTO = {"session_id": "{draft}", "name": "img_000.jpg"}

# (name, method, path, body) -- `{draft}`, `{live}`, `{job}`, `{note}` and
# `{kid}` are Alice's; `{bobs}` is Bob's own listing.
def _listing(world):
    return Listing(title="pwned", price=1.0).model_dump()


ATTACKS = [
    ("read a draft", "GET", "/api/listings/{draft}", None),
    ("save over a draft", "POST", "/api/save/{draft}", "listing"),
    ("patch a draft", "PATCH", "/api/listings/{draft}", {"price": 1}),
    ("quick-edit a draft", "POST", "/api/listings/{draft}/quick-edit", {"price": 1}),
    ("quick-edit a live listing", "POST", "/api/listings/{live}/quick-edit", {"price": 1}),
    ("reorder photos", "PATCH", "/api/listings/{draft}/images/order",
     {"images": ["img_000.jpg"]}),
    ("answer a conflict", "POST", "/api/listings/{draft}/resolve-conflict",
     {"field": "title", "choice": "mine"}),
    ("prepare for editing", "POST", "/api/listings/{live}/prepare-for-editing", None),
    ("relist", "POST", "/api/listings/{live}/relist", None),
    ("duplicate", "POST", "/api/listings/{draft}/duplicate", None),
    ("split", "POST", "/api/listings/{draft}/split", {"images": ["img_000.jpg"]}),
    ("delete", "DELETE", "/api/listings/{draft}", None),
    ("bulk delete", "POST", "/api/listings/bulk-delete", {"ids": ["{draft}"]}),
    ("merge preview", "POST", "/api/listings/merge/preview",
     {"target_id": "{draft}", "source_ids": ["{bobs}"]}),
    ("merge into hers", "POST", "/api/listings/merge",
     {"target_id": "{draft}", "source_ids": ["{bobs}"]}),
    ("merge hers away", "POST", "/api/listings/merge",
     {"target_id": "{bobs}", "source_ids": ["{draft}"]}),
    ("publish", "POST", "/api/publish",
     {"session_id": "{draft}", "listing": "listing", "mode": "draft"}),
    ("refine", "POST", "/api/refine",
     {"session_id": "{draft}", "listing": "listing", "prompt": "x"}),
    ("start over", "POST", "/api/identify/{draft}", None),
    ("start over in the background", "POST", "/api/identify-async/{draft}", None),
    ("fill in specifics", "POST", "/api/autofill-specifics/{draft}",
     {"session_id": "{draft}", "listing": "listing"}),
    ("delete a photo", "POST", "/api/delete-image",
     {"session_id": "{draft}", "name": "img_000.jpg"}),
    ("rotate a photo", "POST", "/api/rotate-image",
     {"session_id": "{draft}", "name": "img_000.jpg", "degrees": 90}),
    ("add photos", "POST", "/api/upload-more/{draft}", "photo"),
    ("read a photo's file", "GET", "/api/image/file/{draft}/img_000.jpg", None),
    ("edit a photo", "POST", "/api/edit-image", Form(PHOTO, "file")),
    ("remove a background", "POST", "/api/image/remove-bg", Form(PHOTO)),
    ("restore the original", "POST", "/api/image/restore-original", Form(PHOTO)),
    ("apply a cutout", "POST", "/api/cutout/apply",
     Form({**PHOTO, "source_sha": "x"}, "mask")),
    ("cut out in the cloud", "POST", "/api/cutout/cloud", Form(PHOTO)),
    ("compose a cutout", "POST", "/api/cutout/compose", Form(PHOTO, "mask")),
    ("list videos", "GET", "/api/listings/{draft}/video", None),
    ("add a video", "POST", "/api/listings/{draft}/video", "video"),
    ("delete a video", "DELETE", "/api/listings/{draft}/video/video_1.mp4", None),
    ("buy into inventory", "POST", "/api/inventory/add",
     {"session_id": "{draft}", "listing": "listing"}),
    ("end on eBay", "POST", "/api/ebay/end-listing", {"session_id": "{live}"}),
    ("end on another marketplace", "POST", "/api/othershop/end-listing",
     {"session_id": "{live}"}),
    ("check before publishing", "POST", "/api/publish-preflight",
     {"session_id": "{draft}", "listing": "listing"}),
    ("diagnose a refused publish", "POST", "/api/ebay/diagnose-block",
     {"session_id": "{draft}", "listing": "listing"}),
    ("skip a cutout", "POST", "/api/cutout/skip",
     {"session_id": "{draft}", "name": "img_000.jpg"}),
    # The bulk actions: ids ticked in Manage, carried in the body.
    ("end several on eBay", "POST", "/api/ebay/end-listings",
     {"listing_ids": ["{live}"]}),
    ("end and relist", "POST", "/api/ebay/end-and-relist",
     {"listing_ids": ["{live}"]}),
    ("lower prices", "POST", "/api/ebay/lower-prices",
     {"listing_ids": ["{live}"], "percent": 10}),
    ("move to a store category", "POST", "/api/ebay/move-store-category",
     {"listing_ids": ["{live}"], "store_category_id": "1"}),
    ("send offers", "POST", "/api/ebay/send-offers",
     {"listing_ids": ["{live}"], "percent": 10, "message": "hi"}),
    ("send offers to the ticked", "POST", "/api/ebay/send-offers-ticked",
     {"listing_ids": ["{live}"], "percent": 10, "message": "hi"}),
    ("fill in several", "POST", "/api/listings/enrich",
     {"listing_ids": ["{draft}"]}),
    ("crosspost to Etsy", "POST", "/api/crosspost/etsy/review",
     {"listing_ids": ["{live}"]}),
    ("job status", "GET", "/api/bulk/status/{job}", None),
    ("job brief", "GET", "/api/bulk/status/{job}/brief", None),
    ("cancel the job", "POST", "/api/bulk/cancel/{job}", None),
    ("answer the job's notes", "POST", "/api/bulk/notes/{job}", {"notes": {"0": "pwn"}}),
    ("search the job's photo", "POST", "/api/bulk/notes/{job}/google",
     {"gi": 0, "photo": "/media/{draft}/optimized/img_000.jpg", "notes": "x"}),
    ("delete the job's photo", "POST", "/api/bulk/notes/{job}/delete-photo",
     {"gi": 0, "photo": "/media/{draft}/optimized/img_000.jpg"}),
    ("delete the job's item", "POST", "/api/bulk/notes/{job}/delete-item",
     {"gi": 0, "photo": "/media/{draft}/optimized/img_000.jpg"}),
    ("merge the job's items", "POST", "/api/bulk/notes/{job}/merge-items",
     {"items": [{"gi": 0, "photo": "a"}, {"gi": 1, "photo": "b"}]}),
    ("split the job's item", "POST", "/api/bulk/notes/{job}/split", {"notes": ""}),
    ("import status", "GET", "/api/ebay/import-status/{job}", None),
    ("read her notifications", "POST", "/api/notifications/read",
     {"ids": ["{note}"]}),
    ("list notifications", "GET", "/api/notifications", None),
    ("list listings", "GET", "/api/listings", None),
    ("suggest an Etsy category", "POST", "/api/etsy/suggest-taxonomy/{draft}", {}),
    # A seller's reference links are theirs too.
    ("reword her reference", "PATCH", "/api/expert-knowledge/{kid}",
     {"note": "pwned"}),
    ("refresh her reference", "POST", "/api/expert-knowledge/{kid}/refresh", None),
    ("delete her reference", "DELETE", "/api/expert-knowledge/{kid}", None),
]


def _fill(value, world):
    if isinstance(value, str):
        if value == "listing":
            return _listing(world)
        return value.format(**{k: world[k] for k in ("draft", "live", "bobs", "job",
                                                     "kid")},
                            note=(world["note"] or {}).get("id", ""))
    if isinstance(value, list):
        return [_fill(v, world) for v in value]
    if isinstance(value, dict):
        return {k: _fill(v, world) for k, v in value.items()}
    return value


def _call(client, world, method, path, body):
    url = _fill(path, world)
    if body == "photo":
        return client.post(url, files=[("files", ("x.jpg", _jpeg(), "image/jpeg"))])
    if body == "video":
        return client.post(url, files=[("file", ("v.mp4", b"\x00" * 64, "video/mp4"))])
    if isinstance(body, Form):
        files = [(field, (f"{field}.png", _png(), "image/png"))
                 for field in body.files]
        return client.post(url, data=_fill(body.fields, world), files=files or None)
    payload = _fill(body, world) if body is not None else None
    return client.request(method, url, json=payload)


@pytest.mark.parametrize("who", ["bob", "nobody"])
@pytest.mark.parametrize("name, method, path, body", ATTACKS,
                         ids=[a[0] for a in ATTACKS])
def test_another_seller_cannot_reach_alices_work(world, who, name, method,
                                                 path, body):
    before = _state(world)

    r = _call(world[who], world, method, path, body)

    assert r.status_code < 500, f"{name}: {r.status_code} {r.text[:300]}"
    if r.status_code < 400:
        # Answered: then it answered about the caller's own things only.
        assert TITLE not in r.text, f"{name} showed Alice's work: {r.text[:300]}"
        assert ALICES_PHOTO not in r.content, f"{name} served Alice's photo"
    assert _state(world) == before, f"{name} changed Alice's work"
    for rec in _records_in(world["handed"]):
        if rec.get("id") in (world["draft"], world["live"]):
            assert rec.get("status") == "missing" and not rec.get("listing"), (
                f"{name} handed Alice's record to a background run: {rec}")


def _records_in(value) -> list:
    """Every dict with an id anywhere inside what a background run was handed."""
    if isinstance(value, dict):
        return [value] if "id" in value else []
    if isinstance(value, (list, tuple)):
        return [r for v in value for r in _records_in(v)]
    return []


def test_alice_herself_is_not_refused(world):
    """The same calls are not simply refused for everybody."""
    alice = world["alice"]
    assert alice.get(f"/api/listings/{world['draft']}").status_code == 200
    assert alice.get(f"/api/bulk/status/{world['job']}").status_code == 200
    r = alice.post(f"/api/save/{world['draft']}",
                   json={**_doc(world, world["draft"]), "title": TITLE + "!"})
    assert r.status_code == 200, r.text
    notes = alice.get("/api/notifications").json()["notifications"]
    assert [n["title"] for n in notes] == [TITLE]


def test_a_store_items_record_id_cannot_be_claimed(world):
    """The mirror claim: an `ebay-<item>` id is the import's to create, for
    the seller whose store the item is in -- never a caller's."""
    for who in ("bob", "nobody"):
        r = world[who].post(f"/api/save/ebay-{ITEM}", json=_listing(world))
        assert r.status_code == 404, r.text
    assert world["db"].get_listing(f"ebay-{ITEM}") is None


@pytest.mark.parametrize("path", ["/api/sale-events/remove-listings",
                                  "/api/sale-events/E1/listings"])
def test_bob_cannot_tick_alices_listings_into_a_sale(world, path):
    """Sale events act on ids from the body; the read behind them is scoped to
    the caller, so Alice's listing never reaches the eBay call."""
    from backend.routers import sale_events as route

    seen: list = []
    world["mp"].setattr(route.sale_events, "remove",
                        lambda uid, creds, records: seen.extend(records) or _Report())
    world["mp"].setattr(route.sale_events, "add",
                        lambda uid, creds, event_id, records, move=False:
                        (seen.extend(records), ({}, _Report()))[1])
    world["mp"].setattr(route, "_listing", lambda *a, **k: {})
    before = _state(world)

    r = world["bob"].post(path, json={"listing_ids": [world["live"]]})

    # Her id comes back as the "missing" placeholder the route reports for
    # anything that is not the caller's -- never with her record behind it.
    theirs = [rec for rec in seen if rec.get("id") == world["live"]]
    assert theirs, "the route did not get as far as the sale call"
    assert all(rec.get("status") == "missing" and not rec.get("listing")
               for rec in theirs), theirs
    assert TITLE not in r.text
    assert r.status_code < 500
    assert _state(world) == before


class _Report:
    def as_dict(self):
        return {}
