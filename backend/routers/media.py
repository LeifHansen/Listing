"""Media tickets, and the ticketed form of the two /media routes.

The web app reaches its own photos with the session cookie, which a browser
attaches to every <img> on the same origin. The iOS and Android shells cannot
do that: their pages live on capacitor://localhost (or https://localhost),
they authenticate with an `Authorization: Bearer` header, and an <img> or a
<video> has no way to send one. So a signed-in app asks for a media ticket
and puts it in the PATH of the URLs it shows:

    GET /api/media-ticket  ->  {"ticket": "<40 hex>", "path_prefix": ...}
    /media/t/<ticket>/<session>/optimized/<name>
    /media/t/<ticket>/<session>/video/<name>

In the path rather than the query because four of the app's image sites add
`?v=` to a URL by plain concatenation; a segment survives that, a parameter
would not. A ticket opens only its own account's photos and videos, reads
only, and is never a session (services/media_access.issue_ticket).

The serving and the owner check are services/media_access's, shared with the
plain routes in main.py, so the two forms cannot drift apart.
"""
from __future__ import annotations

import logging
import re

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from .. import auth
from ..services import media_access
from . import deps

router = APIRouter()


@router.get("/api/media-ticket")
def media_ticket(request: Request):
    """This account's media ticket. A signed-in caller only: the ticket is
    the account's key to its own photos, so an anonymous caller has none."""
    user = auth.current_user(request)
    if not user:
        return JSONResponse(status_code=401, content={
            "code": "login_required",
            "detail": "Log in to see your listings' photos and videos."})
    return media_access.issue_ticket(user)


@router.get("/media/t/{ticket}/{session_id}/optimized/{name}")
def media_photo_by_ticket(ticket: str, session_id: str, name: str,
                          request: Request, v: str = ""):
    """A listing photo, for the holder of its owner's media ticket -- or for
    anyone the plain route would serve it to (a published listing's photo
    is public at either address)."""
    path = media_access.photo_path(session_id, name)
    if path is None:
        return media_access.not_found()
    grant = media_access.authorize(
        request, session_id, name, media_access.PHOTO, ticket=ticket,
        identity=lambda: deps.uid(request))
    if grant.refusal is not None:
        return grant.refusal
    return media_access.photo_response(request, session_id, name, path, grant,
                                       v=v)


@router.get("/media/t/{ticket}/{session_id}/video/{name}")
def media_video_by_ticket(ticket: str, session_id: str, name: str,
                          request: Request):
    """A listing video, for the holder of its owner's media ticket. The local
    copy answers Range requests, which is what lets the player seek."""
    found = media_access.video_file(session_id, name)
    if found is None:
        return media_access.not_found()
    safe, path = found
    grant = media_access.authorize(
        request, session_id, safe, media_access.VIDEO, ticket=ticket,
        identity=lambda: deps.uid(request))
    if grant.refusal is not None:
        return grant.refusal
    return media_access.video_response(session_id, safe, path, grant)


# --- the ticket stays out of the access log ----------------------------------

_TICKET_IN_PATH = re.compile(r"^/media/t/[^/?]+/")


class _HideMediaTickets(logging.Filter):
    """Replace the ticket in a /media/t/ access line.

    uvicorn's access log has its own handler, which the app's redacting
    formatter never sees, and main's filter only scrubs a path with a query
    string. A ticket opens its account's media for up to a day, so it must
    not sit in the retained log. The session id is left in, so the line
    still says which listing was fetched. uvicorn's access record args are
    (client_addr, method, full_path, http_version, status_code)."""

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            args = record.args
            if (isinstance(args, tuple) and len(args) == 5
                    and str(args[2]).startswith("/media/t/")):
                record.args = (args[0], args[1],
                               _TICKET_IN_PATH.sub("/media/t/<ticket>/",
                                                   str(args[2])),
                               args[3], args[4])
        except Exception:  # noqa: BLE001 - never eat a line over scrubbing
            pass
        return True


_access_log = logging.getLogger("uvicorn.access")
if not any(isinstance(f, _HideMediaTickets) for f in _access_log.filters):
    _access_log.addFilter(_HideMediaTickets())
