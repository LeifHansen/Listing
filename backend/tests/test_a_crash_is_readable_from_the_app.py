"""A crash answered to the native app can be read by the native app.

The catch-all 500 handler runs outside every middleware, the CORS one
included. It put the security headers back by hand and not the CORS ones,
so from the app shells' origins the crash reached the WebView as a CORS
failure -- a network error -- and the reference the handler exists to give
the seller never arrived. The 503 for a storage outage, raised inside the
stack, was readable all along; the 500 was the one answer that was not.
"""
from __future__ import annotations

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.routing import APIRoute
from fastapi.testclient import TestClient

from backend import main


@pytest.fixture()
def crashing(dbmod, monkeypatch):
    monkeypatch.setattr(main, "db", dbmod)

    def boom():
        raise RuntimeError("the thing that actually broke")

    route = APIRoute("/api/_test_crash_for_the_app", boom, methods=["GET"])
    main.app.router.routes.insert(0, route)
    try:
        yield TestClient(main.app, raise_server_exceptions=False)
    finally:
        main.app.router.routes.remove(route)


@pytest.mark.parametrize("origin", ["capacitor://localhost", "https://localhost"])
def test_the_app_shells_can_read_the_crash_and_its_reference(crashing, origin):
    res = crashing.get("/api/_test_crash_for_the_app",
                       headers={"Origin": origin})

    assert res.status_code == 500
    assert res.headers["access-control-allow-origin"] == origin
    assert "x-request-id" in res.headers["access-control-expose-headers"].lower()
    assert "origin" in res.headers.get("vary", "").lower()
    assert res.headers["X-Request-Id"] in res.json()["detail"]


def test_an_unknown_origin_is_not_let_read_it(crashing):
    res = crashing.get("/api/_test_crash_for_the_app",
                       headers={"Origin": "https://evil.example"})

    assert res.status_code == 500
    assert "access-control-allow-origin" not in res.headers


def test_a_crash_with_no_origin_is_unchanged(crashing):
    res = crashing.get("/api/_test_crash_for_the_app")

    assert res.status_code == 500
    assert "access-control-allow-origin" not in res.headers
    assert res.headers["x-content-type-options"] == "nosniff"
