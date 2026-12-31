"""A new route must not be able to reintroduce P0-01.

P0-01 was possession of a listing id granting access to the listing. It was
fixed route by route, and nothing stops the next route from forgetting: the
check is a line someone has to remember to write, in a file with 105 handlers,
and a session id is not a secret — it rides in the public /media URLs handed to
eBay, so it turns up in eBay's listing pages, in the seller's browser history
and in any log that records image fetches.

So this walks the AST of every module that registers routes — main.py and
the modules split out of it under routers/ — finds every handler scoped to
one listing or one session, and requires each of them to be ownership-checked
somewhere in its call graph — or to appear below with a reason. It is a pure
source scan: it needs neither fastapi nor a booted app, and it fails on the
route that was added rather than on the seller who found it.

Nothing here is a claim that the check is CORRECT —
`deps.assert_session_owner`'s own behaviour (fail closed on a database
outage, anonymous sessions still usable) is tested in
test_session_alias_authorization.py. This is the weaker, broader claim the
suite could not otherwise make: that no scoped route lacks one entirely.
"""
from __future__ import annotations

import ast
import re
from pathlib import Path

import pytest

MAIN = Path(__file__).resolve().parents[1] / "main.py"
# main.py held every handler until the split into routers/ began. A handler
# moved out of the scan's sight would be exactly how the next cross-user read
# ships unreviewed, so the scan reads every module there too.
SOURCES = [MAIN, *sorted((MAIN.parent / "routers").glob("*.py"))]
DEFINED = [(path.relative_to(MAIN.parent), n)
           for path in SOURCES for n in ast.parse(path.read_text()).body
           if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))]
FUNCS = {n.name: n for _where, n in DEFINED}
WHERE = {n.name: where for where, n in DEFINED}

# Three of the four shapes an ownership check takes in this file: the shared
# helper, the media routes' own guard (services/media_access.authorize, which
# also lets a signed link or a published listing's photo through -- pinned at
# its far end below), and the inline comparison for a handler that already
# holds the record. The fourth -- threading the caller's identity into the
# lookup so the QUERY is scoped -- cannot be a substring match, because the
# same expression appears in log lines that check nothing; _scopes_a_call
# below finds it.
OWNERSHIP = re.compile(r"deps\.assert_session_owner|media_access\.authorize\("
                       r"|\['user_id'\] != |\.get\('user_id'\) != ")

# How this file spells "who is asking". signed_in_uid is the same id with a
# 401 for an anonymous caller -- the inbox and sale-event routes use it.
IDENTITY = re.compile(r"deps\.uid\(request\)|run_in_threadpool\(deps\.uid, request\)"
                      r"|deps\.signed_in_uid\(request\)"
                      r"|run_in_threadpool\(deps\.signed_in_uid, request\)"
                      r"|user\['id'\]|creds\['_uid'\]")

# Calls that only RECORD who is asking. note_user tags the error log with the
# caller; it sits inside the helper every handler calls to learn who that is,
# so counting it as a scoped lookup made every such handler look checked.
RECORDS_ONLY = ("debug", "info", "warning", "error", "exception", "critical",
                "note_user")

# Every identifier namespace a route can be scoped by — not just the listing
# ids P0-01 was about. A bulk job holds a seller's drafts and photos, so its
# id needs an owner too.
SCOPED_ARGS = {"session_id", "listing_id", "record_id", "sid",
               "job_id"}

# Routes that are scoped by one of those names and deliberately do NOT check.
# Each needs a reason, and the reason is asserted below — an exemption that
# stops being true has to fail here rather than sit in a comment.
EXEMPT = {
    "tokens_confirm":
        "`session_id` is a Stripe Checkout session, not a listing session — "
        "a different namespace. It requires a login and confirms against "
        "Stripe scoped to that user.",
    "admin_get_listing":
        "A superadmin console route: the cross-user read is the point. "
        "Access is gated by require_superadmin — fail-closed, the role "
        "re-read from the user row on every request, 404 to everyone else "
        "— pinned by test_admin_requires_a_superadmin.py.",
}


def _routes(node) -> list[tuple[str, str]]:
    out = []
    for d in node.decorator_list:
        if (isinstance(d, ast.Call) and isinstance(d.func, ast.Attribute)
                and d.func.attr in ("get", "post", "put", "patch", "delete") and d.args):
            try:
                out.append((d.func.attr.upper(), ast.literal_eval(d.args[0])))
            except ValueError:            # a computed path — not expected here
                out.append((d.func.attr.upper(), "<computed>"))
    return out


def _scopes_a_call(node) -> bool:
    """Is the caller's identity passed INTO a call — i.e. does the lookup
    itself filter by owner (`db.delete_listing(id, deps.uid(request))`)?
    Directly, or through the local it was put in first
    (`uid = deps.uid(request)` ... `jobstore.internal(job_id, uid)`).

    An argument, deliberately, not a substring of the function: a handler that
    only logs `deps.uid(request)` has checked nothing, and that is exactly what
    `delete_listing` also does one line below its real check.
    """
    held = {t.id for a in ast.walk(node) if isinstance(a, ast.Assign)
            and IDENTITY.search(ast.unparse(a.value))
            for t in a.targets if isinstance(t, ast.Name)}
    for call in ast.walk(node):
        if not isinstance(call, ast.Call):
            continue
        target = ast.unparse(call.func)
        if target.split(".")[-1] in RECORDS_ONLY:
            continue
        args = call.args + [k.value for k in call.keywords]
        if any(IDENTITY.search(ast.unparse(a))
               or any(isinstance(n, ast.Name) and n.id in held for n in ast.walk(a))
               for a in args):
            return True
    return False


def _guarded(node, depth: int = 0, seen: frozenset = frozenset()) -> bool:
    """Does an ownership check appear anywhere in this handler's call graph?"""
    if depth > 3 or node.name in seen:
        return False
    if OWNERSHIP.search(ast.unparse(node)) or _scopes_a_call(node):
        return True
    seen = seen | {node.name}
    called = {c.func.id for c in ast.walk(node)
              if isinstance(c, ast.Call) and isinstance(c.func, ast.Name)}
    return any(name in FUNCS and _guarded(FUNCS[name], depth + 1, seen)
               for name in called)


def _scoped_handlers() -> dict:
    out = {}
    for name, node in FUNCS.items():
        routes = _routes(node)
        if not routes:
            continue
        args = {a.arg for a in node.args.args + node.args.kwonlyargs}
        if not (SCOPED_ARGS & args
                or any(f"{{{i}}}" in path for _m, path in routes for i in SCOPED_ARGS)):
            continue
        out[name] = (routes, node)
    return out


SCOPED = _scoped_handlers()

# Ids a handler takes from its BODY rather than its path (CO-11). A bulk
# action reads `payload["listing_ids"]`, publish reads `req.session_id`, a
# merge reads a target and its sources: each reaches listings exactly like a
# path-scoped route does, so possession of an id granting access is the same
# hole there -- and the scan above, which looks at parameters and paths, does
# not see any of them.
BODY_IDS = re.compile(
    r"\breq\.(?:session_id|listing_id|target_id|source_ids|ids|listing_ids)\b"
    r"|payload(?:\.get\(|\[)\s*['\"](?:ids|listing_ids|session_id|listing_id"
    r"|target_id|source_ids)['\"]"
    r"|\b_(?:ticked_|merge_)?ids\(")
# ...and a request model that CARRIES one, whether or not the handler reads it
# by that spelling (publish_preflight is handed a session id it never names).
ID_FIELDS = {"session_id", "listing_id", "target_id", "source_ids", "ids",
             "listing_ids", "record_id", "job_id"}


def _model_fields() -> dict[str, set]:
    """Every class's annotated fields, its bases' included, by class name."""
    classes = {}
    for path in [MAIN.parent / "models.py", *SOURCES]:
        for n in ast.walk(ast.parse(path.read_text())):
            if isinstance(n, ast.ClassDef):
                own = {a.target.id for a in n.body
                       if isinstance(a, ast.AnnAssign) and isinstance(a.target, ast.Name)}
                bases = [b.id for b in n.bases if isinstance(b, ast.Name)]
                classes[n.name] = (own, bases)

    def fields(name, seen=()):
        own, bases = classes.get(name, (set(), []))
        return own.union(*(fields(b, seen + (name,)) for b in bases
                           if b not in seen))
    return {name: fields(name) for name in classes}


MODEL_FIELDS = _model_fields()


def _carries_ids_in_its_body(node) -> bool:
    if BODY_IDS.search(ast.unparse(node)):
        return True
    for arg in node.args.args + node.args.kwonlyargs:
        names = {n.id for n in ast.walk(arg.annotation)
                 if isinstance(n, ast.Name)} if arg.annotation else set()
        if any(MODEL_FIELDS.get(n, set()) & ID_FIELDS for n in names):
            return True
    return False


BODY_SCOPED = {name: (_routes(node), node) for name, node in FUNCS.items()
               if _routes(node) and name not in SCOPED
               and _carries_ids_in_its_body(node)}


def test_the_scan_found_the_routes_it_is_meant_to_guard():
    """A scan that silently matches nothing passes forever. These are the
    handlers P0-01 was actually about; if one is renamed the list moves with
    it, but the scan going empty is the failure this catches."""
    assert len(SCOPED) >= 20, f"only found {len(SCOPED)}: {sorted(SCOPED)}"
    for expected in ("save_listing", "patch_listing", "get_listing",
                     "relist_listing", "upload_more", "bulk_status",
                     "import_status"):
        assert expected in SCOPED, f"{expected} is no longer being scanned"


def test_asking_who_is_asking_is_not_a_check():
    """Resolving the caller's id checks it against nothing. The resolver hands
    the id to the error log, and the scan used to follow a handler into it
    and read that as a lookup scoped by owner — so any handler that so much
    as asked who was calling passed, whatever it then did with the id."""
    assert "uid" in FUNCS, "the resolver is no longer in the scan's call graph"
    handler = ast.parse(
        "def peek(listing_id, request):\n"
        "    who = uid(request)\n"
        "    log.info('peek by %s', who)\n"
        "    return db.get_listing(listing_id)\n").body[0]
    assert not _guarded(handler)


def test_no_function_name_is_defined_in_two_scanned_modules():
    """The call graph is followed by bare name. Two modules defining the same
    one would let the scan read one module's function as the other's, and a
    guarded helper could vouch for an unguarded copy of itself."""
    seen: dict[str, list[str]] = {}
    for where, node in DEFINED:
        seen.setdefault(node.name, []).append(f"{where}:{node.lineno}")
    twice = {name: at for name, at in seen.items() if len(at) > 1}
    assert not twice, twice


@pytest.mark.parametrize("name", sorted(SCOPED))
def test_a_listing_scoped_route_checks_who_is_asking(name):
    routes, node = SCOPED[name]
    if name in EXEMPT:
        assert EXEMPT[name].strip(), "an exemption needs a reason"
        return
    where = " ".join(f"{m} {p}" for m, p in routes)
    assert _guarded(node), (
        f"{where} ({name}, {WHERE[name]}:{node.lineno}) is scoped to one "
        f"listing and never checks who is asking. Call "
        f"deps.assert_session_owner, or compare the record's user_id — or "
        f"add it to EXEMPT with a reason.")


def test_the_scan_found_the_routes_that_take_ids_in_their_body():
    """As above: a body scan that matches nothing would pass forever."""
    assert len(BODY_SCOPED) >= 15, f"only found {len(BODY_SCOPED)}: {sorted(BODY_SCOPED)}"
    for expected in ("publish", "publish_preflight", "refine", "inventory_add",
                     "merge_listings", "merge_listings_preview",
                     "bulk_delete_listings", "delete_image", "rotate_image",
                     "end_listing", "marketplace_end_listing", "end_listings",
                     "lower_prices", "crosspost_etsy_review",
                     "notifications_mark_read", "add_to_sale_event",
                     "remove_from_sale_events"):
        assert expected in BODY_SCOPED, f"{expected} is no longer being scanned"


@pytest.mark.parametrize("name", sorted(BODY_SCOPED))
def test_a_route_that_takes_ids_in_its_body_checks_who_is_asking(name):
    routes, node = BODY_SCOPED[name]
    where = " ".join(f"{m} {p}" for m, p in routes)
    assert _guarded(node), (
        f"{where} ({name}, {WHERE[name]}:{node.lineno}) acts on listing ids "
        f"sent in its body and never checks who is asking. Read them through "
        f"db.get_listings(ids, uid), call deps.assert_session_owner on each, "
        f"or compare the record's user_id.")


def test_a_body_id_route_without_a_check_is_caught():
    """The scan can fail: a bulk handler that reads the ticked ids without the
    caller's uid -- or with it only in a log line -- is found and refused."""
    for body in ("    ids = payload.get('listing_ids')\n"
                 "    return db.get_listings(ids, None)\n",
                 "    log.info('bulk by %s', deps.uid(request))\n"
                 "    return [db.get_listing(i) for i in _ticked_ids(payload, 'x')]\n"):
        handler = ast.parse("def bulk(payload, request):\n" + body).body[0]
        assert _carries_ids_in_its_body(handler)
        assert not _guarded(handler)


def test_the_bulk_read_is_scoped_in_the_query_itself():
    """Most body-id routes are seen as guarded because they hand the caller's
    uid to db.get_listings. That is a check only while the read filters on it
    -- the far end, pinned like the delete's below."""
    db_src = (MAIN.parent / "db.py").read_text()
    fn = next(n for n in ast.parse(db_src).body
              if isinstance(n, ast.FunctionDef) and n.name == "get_listings")
    assert "ListingRecord.user_id == user_id" in ast.unparse(fn), \
        "db.get_listings no longer reads only the caller's listings"
    for helper in ("_ticked_records", "_records"):
        assert "db.get_listings(ids, uid)" in ast.unparse(FUNCS[helper]), \
            f"{helper} no longer reads the ticked ids through the scoped read"


@pytest.mark.parametrize("name", sorted(EXEMPT))
def test_every_exemption_is_still_a_real_route(name):
    """An exemption for a route that no longer exists is a hole waiting for
    the next handler that happens to reuse the name."""
    assert name in SCOPED, f"{name} is exempted but is not a scoped route"


def test_the_delete_is_scoped_in_the_query_itself():
    """delete_listing passes the caller's uid rather than reading first, so
    the scan sees it as guarded. That only holds while db.delete_listing
    actually filters on it — pin the far end too."""
    db_src = (MAIN.parent / "db.py").read_text()
    fn = next(n for n in ast.parse(db_src).body
              if isinstance(n, ast.FunctionDef) and n.name == "delete_listing")
    body = ast.unparse(fn)
    assert "user_id" in {a.arg for a in fn.args.args}, \
        "db.delete_listing no longer takes the caller's user id"
    assert "rec.user_id and rec.user_id != user_id" in body, \
        "db.delete_listing no longer refuses a listing owned by someone else"
    # And the route still hands it a uid rather than defaulting to None.
    route = ast.unparse(FUNCS["delete_listing"])
    assert "db.delete_listing(listing_id, deps.uid(request))" in route


def test_the_media_guard_compares_the_owner():
    """The four /media handlers are seen as guarded because they call
    media_access.authorize. That is only a check while the decision behind
    it compares the listing's owner with the caller -- and the media routes
    were the last exemptions in this file, because for years they had no
    check at all (eBay's ingestion and a native <img> carry no session).
    Pin the far end, as the delete and the job readers are pinned."""
    src = (MAIN.parent / "services" / "media_access.py").read_text()
    fns = {n.name: n for n in ast.parse(src).body
           if isinstance(n, ast.FunctionDef)}
    assert "decide(" in ast.unparse(fns["authorize"]), \
        "media_access.authorize no longer asks decide()"
    decide = ast.unparse(fns["decide"])
    assert "caller == owner" in decide, \
        "media_access.decide no longer compares the caller with the owner"
    assert "_ticket_opens(ticket, owner, now)" in decide, \
        "a media ticket is no longer checked against the listing's owner"
    for name in ("media", "media_video", "media_photo_by_ticket",
                 "media_video_by_ticket"):
        assert name in SCOPED and name not in EXEMPT, name


def test_the_job_readers_actually_use_the_uid_they_are_given():
    """The three bulk/import routes are seen as guarded because they thread
    the caller's uid into jobstore's lookup. That is only a check if jobstore
    honours it — the far end of the same trust the delete rests on.

    A job with no owner stays readable by id: the app supports logged-out
    bulk uploads, and that matches `deps.assert_session_owner`'s rule for an
    anonymous session. What must never happen is an OWNED job answering
    someone else.
    """
    js = ast.parse((MAIN.parent / "services" / "jobstore.py").read_text())
    readers = {n.name: n for n in js.body
               if isinstance(n, ast.FunctionDef)
               and n.name in ("snapshot", "snapshot_json", "brief_json")}
    assert set(readers) == {"snapshot", "snapshot_json", "brief_json"}, \
        f"a job reader was renamed or removed: {sorted(readers)}"
    for name, fn in readers.items():
        assert "uid" in {a.arg for a in fn.args.args}, \
            f"jobstore.{name} no longer takes the caller's uid"
        assert "if owner and owner != uid:" in ast.unparse(fn), \
            f"jobstore.{name} no longer refuses a job owned by someone else"
