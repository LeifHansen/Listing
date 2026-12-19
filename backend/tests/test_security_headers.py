"""The response headers a browser needs in order to defend the seller.

None of these were being sent. Each closes a different door:

  - Content-Security-Policy stops an injected payload from loading a remote
    script or calling eval, which is the usual next step after an injection;
  - frame-ancestors / X-Frame-Options stop the app being framed by another
    site, which matters because it has publish and delete buttons;
  - X-Content-Type-Options stops a browser guessing that an uploaded file is
    HTML and running it — this app takes file uploads from the public;
  - Referrer-Policy stops session ids in URLs leaking to third parties in the
    Referer header (they are already in every /media URL);
  - Permissions-Policy turns off capabilities the app does not use.

What these tests pin is that the CSP exists, that it forbids the things it
must, and that it still permits what the app genuinely loads, so a future
tightening cannot quietly break the fonts or the eBay-hosted photos. The
script-src half — hashes for the app's own inline scripts instead of
'unsafe-inline' — has its own file, test_csp_script_hashes.py.
"""
from __future__ import annotations

import re

import pytest

# Importing backend.main pulls the whole app in. The `checks` job installs
# neither of these, so it skips this file; the smoke job's "API tests" step is
# where it runs, and that step fails on a skip so this can never quietly stop
# running.
pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient


@pytest.fixture()
def api():
    from backend import main

    return TestClient(main.app)


def test_every_response_carries_the_headers(api):
    headers = api.get("/api/health").headers

    assert headers["x-content-type-options"] == "nosniff"
    assert headers["x-frame-options"] == "DENY"
    assert headers["referrer-policy"] == "strict-origin-when-cross-origin"
    assert "camera=(self)" in headers["permissions-policy"]
    assert "microphone=()" in headers["permissions-policy"]


def test_the_csp_forbids_the_things_it_must(api):
    csp = api.get("/api/health").headers["content-security-policy"]

    assert "default-src 'self'" in csp
    assert "frame-ancestors 'none'" in csp
    assert "object-src 'none'" in csp
    assert "base-uri 'self'" in csp
    # A wide-open script-src would make the whole header decorative. This
    # pinned `script-src 'self' 'unsafe-inline'` while that was the interim
    # policy; script-src now carries per-script hashes instead, so it asserts
    # the property rather than the string. See test_csp_script_hashes.py.
    script_src = next(p for p in csp.split("; ") if p.startswith("script-src"))
    assert "'self'" in script_src
    assert "'unsafe-inline'" not in script_src, script_src
    assert "script-src *" not in csp


def test_the_csp_still_allows_what_the_app_actually_loads(api):
    """A policy that breaks the app on deploy is worse than a partial one.
    Listings show eBay-hosted photos, the photo editor works on canvas blobs
    before anything is uploaded, and the two typefaces are this origin's own
    files (frontend/public/fonts) -- so the font directives name nobody else,
    where they used to allow Google's font hosts."""
    csp = api.get("/api/health").headers["content-security-policy"]

    assert "font-src 'self' data:" in csp
    assert "style-src 'self' 'unsafe-inline'" in csp
    assert "fonts.googleapis.com" not in csp
    assert "fonts.gstatic.com" not in csp
    assert "img-src 'self' https: data: blob:" in csp


def test_the_fonts_are_served_from_here_and_kept(api):
    """The app's stylesheet and its static pages both ask this origin for the
    faces. They are versioned by directory, so they are cached like a hashed
    asset: a font that had to be revalidated would flash fallback type on
    every load while the browser waited to hear nothing had changed."""
    from backend import main

    fonts = main.FRONTEND_DIR / "fonts" / "v1"
    if not fonts.is_dir():
        pytest.skip("no built frontend (run `npm run build` in frontend/)")
    sheet = api.get("/fonts/v1/fonts.css")
    assert sheet.status_code == 200
    assert "immutable" in sheet.headers["cache-control"]
    named = re.findall(r'url\("(/fonts/v1/[^"]+\.woff2)"\)', sheet.text)
    assert len(named) == 6, named
    for url in named:
        face = api.get(url)
        assert face.status_code == 200, url
        assert face.content[:4] == b"wOF2", url
        assert "immutable" in face.headers["cache-control"]


def test_an_error_response_is_protected_too(api):
    """Headers set per-route would miss exactly the responses an attacker
    steers the app into."""
    headers = api.get("/api/listings/definitely-not-a-real-listing").headers

    assert headers["x-content-type-options"] == "nosniff"
    assert "content-security-policy" in headers


def test_hsts_is_sent_only_over_https(api):
    """Sending it on a plain-HTTP local run pins a developer's browser to
    https://localhost, which nothing here serves."""
    plain = api.get("/api/health")
    assert "strict-transport-security" not in plain.headers

    behind_proxy = api.get("/api/health",
                           headers={"x-forwarded-proto": "https"})
    assert "max-age=31536000" in behind_proxy.headers[
        "strict-transport-security"]
