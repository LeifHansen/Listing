"""A recorded failure keeps the path it happened on, not what was secret in it.

The error log stores, for every failure it records (and every WARNING the
capture handler mirrors), the path of the request it happened in; a browser
crash report stores the page's whole URL. A warning raised while serving
`/media/t/<ticket>/...` put the ticket, a 40-hex credential good for up to a
day, into `error_events.route`, which the console shows and the daily archive
copies to object storage. A crash report from a page whose address carried a
query string kept the query string, sign-in codes included.

The route now goes through the same scrub as the message beside it (any run
of 32 or more hex characters becomes `<hex>`) and loses its query string and
fragment. The path itself is kept: it is what tells the bug's story.
"""
from __future__ import annotations

import contextvars

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402

from backend import config, main, ratelimit  # noqa: E402
from backend.services import errorlog  # noqa: E402

TICKET = "6a1b2c3d" + "0123456789abcdef0123456789abcdef"  # expiry + mac


@pytest.fixture
def log_table(dbmod, monkeypatch):
    monkeypatch.setattr(config, "ERROR_CAPTURE_ENABLED", True)
    errorlog.flush()  # nothing another test queued lands in this table
    yield dbmod
    errorlog.flush()


def _route_of(db, fingerprint: str) -> str:
    rows = {r["fingerprint"]: r for r in db.error_events_list()}
    return rows[fingerprint]["route"]


def _in_a_request(path: str, fn):
    """Run `fn` inside a request context of its own, as the middleware opens
    one, without leaving it set for whatever runs next on this thread."""
    def inside():
        errorlog.begin_request("GET", path)
        return fn()
    return contextvars.copy_context().run(inside)


def test_a_ticket_in_the_request_path_is_not_recorded(log_table):
    fp = _in_a_request(
        f"/media/t/{TICKET}/sessions/s1/img_000.jpg",
        lambda: errorlog.record(message="presign failed for a ticketed photo"))
    errorlog.flush()

    route = _route_of(log_table, fp)
    assert TICKET not in route
    assert route == "/media/t/<hex>/sessions/s1/img_000.jpg"


def test_a_query_string_is_not_recorded(log_table):
    fp = errorlog.record(message="the page fell over",
                         route="/oauth/return?code=v%5E1.1-abc&state=xyz#top")
    errorlog.flush()

    assert _route_of(log_table, fp) == "/oauth/return"


def test_an_ordinary_path_is_kept_as_it_was(log_table):
    fp = errorlog.record(message="ordinary", route="/api/listings/abc")
    errorlog.flush()

    assert _route_of(log_table, fp) == "/api/listings/abc"


def test_a_browser_crash_report_keeps_its_page_and_not_its_query(dbmod,
                                                                 monkeypatch):
    monkeypatch.setattr(main, "db", dbmod)
    monkeypatch.setattr(config, "ERROR_CAPTURE_ENABLED", True)
    ratelimit.reset()
    errorlog.flush()
    client = TestClient(main.app)

    res = client.post("/api/client-errors", json={
        "kind": "react", "name": "TypeError", "message": "x is undefined",
        "stack": "TypeError: x\n    at Card (index.js:1:2)",
        "url": "/listings/abc?code=SECRET-CODE-1234#photos",
        "build": "62ec7e8"})
    assert res.status_code == 202
    errorlog.flush()

    [row] = dbmod.error_events_list()
    assert row["route"] == "/listings/abc"
    ratelimit.reset()
