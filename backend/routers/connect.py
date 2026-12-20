"""Where the app redeems the note a marketplace sign-in left for it.

The app opens a connect in the system browser; the marketplace returns to the
server's callback, which saves the connection and sends the browser on to
<APP_URL_SCHEME>://connect?result=<note> (main._finish_connect). The phone
hands that link to the app, and the app brings the note here with its own
bearer token to learn how the connect went. See services/connect_result for
what the note holds and why a URL scheme is safe to carry it.

Every refusal carries a `code` the app branches on and a `detail` a seller can
act on. The app is expected to look at /api/ebay/status (or the marketplace
roster) afterwards in every case: the note says how the connect ENDED, and
the status endpoint says what is connected NOW, which is what the app shows.
"""
from __future__ import annotations

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from .. import errors
from ..config import log
from ..services import connect_result
from . import deps

router = APIRouter()


def _connect_result_refusal(status: int, code: str, detail: str) -> JSONResponse:
    return JSONResponse(status_code=status, content={"code": code, "detail": detail})


@router.post("/api/auth/connect-result")
def redeem_connect_result(request: Request, payload: dict):
    """Spend a connect note for the signed-in account.

    200 {"marketplace", "status", "why"}; 401 login_required; 400
    connect_result_invalid; 409 connect_result_other_account; 410
    connect_result_expired or connect_result_used; 503
    connect_result_unavailable when the spend could not be recorded.
    """
    try:
        user_id = deps.uid(request)
        if not user_id:
            return _connect_result_refusal(
                401, "login_required",
                "Sign in to Thryft Shop to finish connecting.")
        return connect_result.redeem(str(payload.get("result") or ""), user_id)
    except connect_result.Refused as exc:
        log.info("connect result refused: %s", exc.code)
        return _connect_result_refusal(exc.status, exc.code, exc.detail)
    except errors.StorageUnavailable:
        return _connect_result_refusal(
            503, "connect_result_unavailable",
            "We couldn't check that sign-in just now. Your connection may "
            "still have worked: check it in Account settings in a moment.")
