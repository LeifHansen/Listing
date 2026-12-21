"""A store build of the app is never offered anything to buy.

The iOS binary decided whether to show token packs from what the SERVER said:
with TOKENS_ENABLED and a Stripe key on the server, an approved build that
knew nothing of purchases showed four packs with prices, posted a checkout and
opened Stripe -- a purchase flow the App Store review notes say does not
exist ("There are no in-app purchases"). Nothing in the binary had to change
for that to happen, which is exactly what a store build must never depend on.

So the server answers the app shell as a seller who cannot be sold to: no
packs, `stripe: false`, a checkout refused with a code, and no invitation to
buy in any sentence it writes for the app. A deliberate switch
(NATIVE_TOKEN_SALES) names a platform that may be sold to, and only then does
that platform see today's catalog.

The website is the other half of the promise: "do not silently change existing
web pricing or entitlements". A request that does not come from the app shell
gets exactly what it got before, byte for byte.

The app shell is recognised by the Origin its pages live on (capacitor://
localhost on iOS, https://localhost on Android): the same list CORS admits,
and a header the webview sends on every cross-origin request the app makes.
"""
from __future__ import annotations

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402

from backend import main, ratelimit  # noqa: E402

IOS = "capacitor://localhost"
ANDROID = "https://localhost"
OLD_ANDROID = "http://localhost"
WEB = "https://app.thryftshop.com"


@pytest.fixture
def shop(dbmod, monkeypatch):
    """Billing switched on with Stripe configured -- the state in which an
    approved iOS build used to show prices -- and one signed-up seller.

    Returns (call, checkouts): call(method, path, origin=None, **kw) makes a
    request the way the app does (a bearer token, no cookie), with the Origin
    its pages send; checkouts lists every checkout the server tried to open.
    """
    monkeypatch.setattr(main, "db", dbmod)
    monkeypatch.setattr(main.deps, "db", dbmod)
    monkeypatch.setattr(main.config, "TOKENS_ENABLED", True)
    monkeypatch.setattr(main.config, "STRIPE_SECRET_KEY", "sk_test_" + "0" * 24)
    monkeypatch.setattr(main.config, "NATIVE_TOKEN_SALES", frozenset())
    checkouts: list = []

    def _checkout(uid, pack_id, base_url):
        checkouts.append((uid, pack_id))
        return "https://checkout.stripe.example/c/pay/cs_test_1"
    monkeypatch.setattr(main.tokens, "create_checkout", _checkout)
    ratelimit.reset()

    body = TestClient(main.app).post("/api/auth/signup", json={
        "email": "seller@example.com", "password": "a long enough password"}).json()
    token = body["token"]

    def call(method, path, origin=None, **kw):
        headers = {"Authorization": f"Bearer {token}"}
        if origin:
            headers["Origin"] = origin
        return TestClient(main.app).request(method, path, headers=headers, **kw)
    return call, checkouts


# --- the catalog ------------------------------------------------------------

@pytest.mark.parametrize("origin", [IOS, ANDROID, OLD_ANDROID])
def test_the_app_shell_is_shown_no_packs_and_no_payment_method(shop, origin):
    """Fails against the old code, which served every caller the catalog."""
    call, _ = shop

    status = call("GET", "/api/tokens", origin=origin).json()

    assert status["packs"] == []
    assert status["stripe"] is False
    # Metering itself is untouched: the balance, the reset date and what each
    # feature costs are information, not an offer.
    assert status["enabled"] is True
    assert status["total"] == status["free_remaining"] == main.config.FREE_TOKENS_PER_MONTH
    assert status["costs"] and status["resets_on"]


@pytest.mark.parametrize("origin", [None, WEB])
def test_the_website_gets_exactly_what_it_got_before(shop, origin):
    """Web pricing and entitlements are not this change's to touch: the
    answer is the one tokens.status has always given, byte for byte."""
    call, _ = shop
    res = call("GET", "/api/tokens", origin=origin)
    uid = main.db.get_user_by_email("seller@example.com")["id"]

    assert res.json() == main.tokens.status(uid)
    assert [p["id"] for p in res.json()["packs"]] == [p["id"] for p in main.tokens.PACKS]
    assert res.json()["stripe"] is True


def test_the_anonymous_catalog_is_gated_the_same_way(shop):
    """The app reads /api/tokens before sign-in too (the chip renders
    signed out), so the gate cannot hang off the account."""
    res = TestClient(main.app).get("/api/tokens", headers={"Origin": IOS})
    assert res.json()["packs"] == [] and res.json()["stripe"] is False


# --- checkout ---------------------------------------------------------------

@pytest.mark.parametrize("origin", [IOS, ANDROID])
def test_a_checkout_from_the_app_is_refused_before_stripe_is_asked(shop, origin):
    """An installed build with a catalog cached from before the gate, or a
    hand-made request: refused, with a code the client can branch on and no
    purchase opened anywhere."""
    call, checkouts = shop

    res = call("POST", "/api/tokens/checkout", origin=origin, json={"pack_id": "starter"})

    assert res.status_code == 403
    assert res.json()["code"] == "purchase_unavailable"
    assert checkouts == []
    # The sentence itself sells nothing and points nowhere.
    detail = res.json()["detail"].lower()
    for word in ("buy", "website", "stripe", "http", "price", "$"):
        assert word not in detail, word


def test_a_checkout_from_the_website_still_opens(shop):
    call, checkouts = shop

    res = call("POST", "/api/tokens/checkout", origin=WEB, json={"pack_id": "starter"})

    assert res.status_code == 200
    assert res.json()["url"].startswith("https://checkout.stripe.example/")
    assert len(checkouts) == 1


# --- the deliberate switch ----------------------------------------------------

def test_naming_a_platform_lets_that_platform_and_no_other_buy(shop, monkeypatch):
    """A link-out build is a decision, made twice: the binary is built for it
    and the server names its platform. The server half alone opens only the
    platform it names."""
    call, checkouts = shop
    monkeypatch.setattr(main.config, "NATIVE_TOKEN_SALES", frozenset({"ios"}))

    ios = call("GET", "/api/tokens", origin=IOS).json()
    android = call("GET", "/api/tokens", origin=ANDROID).json()

    assert ios["stripe"] is True and len(ios["packs"]) == len(main.tokens.PACKS)
    assert android["stripe"] is False and android["packs"] == []
    assert call("POST", "/api/tokens/checkout", origin=IOS,
                json={"pack_id": "starter"}).status_code == 200
    assert call("POST", "/api/tokens/checkout", origin=ANDROID,
                json={"pack_id": "starter"}).status_code == 403
    assert len(checkouts) == 1


def test_an_app_origin_nobody_can_name_is_never_sold_to(monkeypatch):
    """A NATIVE_APP_ORIGIN that is neither Capacitor default is still the app,
    but the switch cannot say which store it is in, so it never opens."""
    monkeypatch.setattr(main.config, "NATIVE_APP_ORIGIN", "ionic://localhost")
    monkeypatch.setattr(main.config, "NATIVE_TOKEN_SALES", frozenset({"ios", "android"}))
    assert main.config.app_shell_platform("ionic://localhost") == "app"
    assert main.config.app_shell_may_buy("ionic://localhost") is False
    assert main.config.app_shell_may_buy("capacitor://localhost") is True
    assert main.config.app_shell_may_buy(WEB) is True
    assert main.config.app_shell_may_buy("") is True


def test_the_switch_reads_only_the_platforms_it_knows(fresh_config):
    cfg = fresh_config(NATIVE_TOKEN_SALES=" iOS , web, everything ,android")
    assert cfg.NATIVE_TOKEN_SALES == frozenset({"ios", "android"})
    # Unset is the default, and the default sells to no store build.
    assert fresh_config(NATIVE_TOKEN_SALES="").NATIVE_TOKEN_SALES == frozenset()


# --- running out (OA-04) --------------------------------------------------------
#
# The 402 for an empty balance ended "-- or buy a token pack to keep going
# now." The app strips that clause from a 402 itself, but the same sentence
# also reached it by routes that are not a 402: the error on a bulk item, the
# background-removal note on a batch, and the note saved into a stub draft
# ("Top up (or wait for the monthly reset)"), which syncs to every device.
# Only a caller that can actually buy -- the website, with sales configured --
# is invited to; everything stored is neutral, because it is read later on
# devices other than the one that ran out.

BROKE = {"ok": False, "free_remaining": 0, "purchased": 0}
# The pattern the app uses to strip the invitation from a 402 (lib/api.js
# withoutPurchasePrompt): the neutral sentence is exactly what it leaves.
CLIENT_STRIP = r"\s*[—-]+\s*or buy\b[^.]*\."


def _invites_a_purchase(text: str) -> bool:
    low = (text or "").lower()
    return any(w in low for w in ("buy", "pack", "top up", "purchase"))


def _out_of_tokens(origin, monkeypatch):
    """The 402 an AI route raises for a seller with nothing left."""
    from fastapi import HTTPException
    from starlette.requests import Request
    monkeypatch.setattr(main.config, "TOKENS_ENABLED", True)
    monkeypatch.setattr(main.tokens, "spend", lambda uid, kind, units=1: dict(BROKE))
    monkeypatch.setattr(main.deps, "uid", lambda request: "seller-1")
    headers = [(b"origin", origin.encode())] if origin else []
    request = Request({"type": "http", "method": "POST", "path": "/api/identify",
                       "query_string": b"", "headers": headers})
    with pytest.raises(HTTPException) as refused:
        main.deps.charge_ai(request, "identify")
    assert refused.value.status_code == 402
    return refused.value.detail


@pytest.mark.parametrize("origin", [IOS, ANDROID, OLD_ANDROID])
def test_running_out_in_the_app_is_not_an_invitation_to_buy(shop, origin, monkeypatch):
    detail = _out_of_tokens(origin, monkeypatch)
    assert not _invites_a_purchase(detail), detail
    # The app opens its tokens dialog for a 402 that names tokens.
    assert "token" in detail.lower()


@pytest.mark.parametrize("origin", [None, WEB])
def test_the_website_with_sales_on_is_still_offered_a_pack(shop, origin, monkeypatch):
    detail = _out_of_tokens(origin, monkeypatch)
    assert "buy a token pack" in detail


def test_a_server_that_cannot_sell_invites_nobody(shop, monkeypatch):
    monkeypatch.setattr(main.config, "STRIPE_SECRET_KEY", "")
    detail = _out_of_tokens(WEB, monkeypatch)
    assert not _invites_a_purchase(detail), detail


def test_the_neutral_sentence_is_the_one_the_app_already_shows(shop):
    """Two builds in testers' hands strip the clause themselves; a new
    server must not leave them a different sentence than it writes."""
    import re
    buying = main.tokens.insufficient_message(BROKE, can_buy=True)
    neutral = main.tokens.insufficient_message(BROKE)
    assert re.sub(CLIENT_STRIP, ".", buying, flags=re.I) == neutral
    assert not _invites_a_purchase(neutral)


def test_a_batch_that_runs_out_stores_no_invitation(shop, monkeypatch, tmp_path):
    """The stub draft's note is saved into the listing and syncs to every
    device; the item's error is shown on whichever device watches the batch.
    Neither may tell an app user to buy anything."""
    from PIL import Image
    from backend import storage
    from backend.services import jobstore

    monkeypatch.setattr(main.config, "DATA_DIR", tmp_path)
    jobstore.reset()
    staging = storage.new_session_id()
    pile = storage.optimized_dir(staging)
    pile.mkdir(parents=True, exist_ok=True)
    names = []
    for i in range(2):
        Image.new("RGB", (60, 60), (240, 240, 240)).save(pile / f"p{i}.jpg", "JPEG")
        names.append(f"p{i}.jpg")
    monkeypatch.setattr(main.tokens, "enabled", lambda: True)
    monkeypatch.setattr(main.tokens, "spend", lambda uid, kind, units=1: dict(BROKE))
    monkeypatch.setattr(main, "_load_prefs", lambda uid: {})
    monkeypatch.setattr(main, "_auto_promote_enabled", lambda uid: False)
    monkeypatch.setattr(main.objstore, "upload_optimized", lambda *a, **k: None)
    monkeypatch.setattr(main.db, "upsert_listing", lambda *a, **k: True)
    monkeypatch.setattr(main.claude_ai, "warm_identify_cache", lambda: True)
    jobstore.register("job-1", {"phase": "identifying", "done": False,
                                "items": []}, uid="seller-1")
    try:
        main._run_bulk_job("job-1", staging, False, "seller-1", resumed=True,
                           resume_from={"names": names,
                                        "groups": [{"name": "item", "indices": [0, 1]}],
                                        "done": [], "precharged": {},
                                        "remaining": [0]})
        (item,) = jobstore.snapshot("job-1", "seller-1")["items"]
    finally:
        jobstore.update("job-1", done=True)
        jobstore.reset()

    assert item["status"] == "error"
    assert "token" in item["error"].lower()
    assert not _invites_a_purchase(item["error"]), item["error"]
    (note,) = storage.load_listing(item["session_id"])["missing_info"]
    assert "Start over" in note
    assert not _invites_a_purchase(note), note


def test_the_background_removal_note_is_neutral_too():
    """The batch's bg_error is this sentence after "Not enough tokens for
    background removal -- photos were kept as shot.", built where nothing
    knows which device will read it."""
    assert not _invites_a_purchase(main.tokens.insufficient_message(BROKE))
