"""A plain upload sends the seller's photos nowhere (audit AI-01).

The photo pass of every upload used to show the photos to the orientation
screen (services/orient), which is a call to Anthropic with the photos in it:
for an anonymous caller, for a seller who never agreed to AI, on a request
that asked for no AI at all. The privacy policy promises nothing is sent
before the seller agrees.

Now the screen runs only for a seller who may send their photos: signed in,
with a current AI agreement, AI not paused, within the photo_pass limit --
and never on the manual path (`ai=off`). Everyone else's photos are kept as
shot (the camera's own orientation still applies), and the upload itself is
never refused for it.
"""
from __future__ import annotations

from io import BytesIO

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402
from PIL import Image  # noqa: E402

from backend import config  # noqa: E402
from backend.services import orient  # noqa: E402


def _jpeg() -> bytes:
    buf = BytesIO()
    Image.new("RGB", (640, 480), (180, 120, 60)).save(buf, "JPEG", quality=90)
    return buf.getvalue()


class _Model:
    """The orientation model: every call it is asked, and nothing to turn."""

    def __init__(self) -> None:
        self.calls: list = []

    def ask(self, content, max_tokens):
        self.calls.append(content)
        return {"photos": []}


@pytest.fixture()
def model(monkeypatch):
    m = _Model()
    monkeypatch.setattr(orient, "_enabled", lambda: True)
    monkeypatch.setattr(orient, "_ask", m.ask)
    monkeypatch.setattr(orient, "_WORKERS", 1)
    return m


def _app(monkeypatch, seller):
    from backend import main
    monkeypatch.setattr(main.deps, "uid", lambda request: seller)
    monkeypatch.setattr(main.objstore, "enabled", lambda: False)
    return TestClient(main.app)


def _upload(client, **form):
    res = client.post("/api/upload", data=form,
                      files=[("files", ("a.jpg", _jpeg(), "image/jpeg")),
                             ("files", ("b.jpg", _jpeg(), "image/jpeg"))])
    assert res.status_code == 200, res.text
    return res.json()


def test_an_anonymous_plain_upload_shows_the_photos_to_nobody(
        dbmod, model, monkeypatch):
    client = _app(monkeypatch, None)
    _upload(client)
    assert model.calls == []


@pytest.mark.real_ai_consent
def test_a_seller_who_has_not_agreed_sends_nothing(dbmod, model, monkeypatch):
    client = _app(monkeypatch, "u-not-agreed")
    _upload(client)
    assert model.calls == []


def test_the_manual_path_sends_nothing_even_with_an_agreement(
        dbmod, model, monkeypatch):
    client = _app(monkeypatch, "u-manual")
    _upload(client, ai="off")
    assert model.calls == []


def test_nothing_is_sent_while_ai_is_paused(dbmod, model, monkeypatch):
    monkeypatch.setattr(config, "AI_ENABLED", False)
    client = _app(monkeypatch, "u-paused")
    _upload(client)
    assert model.calls == []


def test_a_server_without_accounts_sends_nothing_by_default(model, monkeypatch):
    """No database, so nobody can be signed in or have agreed: the photos go
    nowhere unless the local-development switch says otherwise."""
    monkeypatch.setattr(config, "AI_WITHOUT_ACCOUNTS", False)
    client = _app(monkeypatch, None)
    _upload(client)
    assert model.calls == []


def test_a_seller_who_has_agreed_still_gets_the_photos_looked_at(
        dbmod, model, monkeypatch):
    """The other side of it: the screen is not switched off, it is asked for
    the people who agreed to it (conftest presumes the test accounts did)."""
    client = _app(monkeypatch, "u-agreed")
    _upload(client)
    assert len(model.calls) == 1


def test_past_the_photo_limit_the_photos_stay_as_shot(dbmod, model, monkeypatch):
    """The photo_pass limit is never a refusal: the upload goes on, and the
    photos past it are not looked at."""
    monkeypatch.setitem(config.AI_LIMITS, "photo_pass", (3, 100, 100))
    client = _app(monkeypatch, "u-limit")
    _upload(client)
    assert len(model.calls) == 1
    _upload(client)          # 2 + 2 > 3: kept as shot, still 200
    assert len(model.calls) == 1


def test_outside_a_drafting_job_the_screen_asks_nothing(tmp_path, model):
    """The module's own rule, without the app around it: no scope, no call."""
    p = tmp_path / "a.jpg"
    p.write_bytes(_jpeg())
    assert orient.screen([p]) == orient._NOTHING
    assert model.calls == []
    with orient.drafting(lambda: False):
        assert orient.screen([p]) == orient._NOTHING
    with orient.drafting(lambda: 1 / 0):
        assert orient.screen([p]) == orient._NOTHING
    assert model.calls == []
    with orient.drafting(lambda: True):
        orient.screen([p])
    assert len(model.calls) == 1
