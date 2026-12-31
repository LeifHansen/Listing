"""The seller's AI agreement: read it, give it, withdraw it.

  GET  /api/ai-consent         anyone. What the dialog shows (the providers
                               this server sends to and what each receives,
                               the version that list is), and where this
                               account stands. Anonymous: needs_login.
  POST /api/ai-consent         signed in. {"version": "<the version the
                               dialog showed>", "platform"?, "build"?}.
                               200 with the new standing; 409
                               {"code": "ai_consent_version_changed",
                               "consent": {...}} when the list changed while
                               the seller was reading it, so they agree to
                               the list that will actually apply.
  POST /api/ai-consent/revoke  signed in. Withdraws it; every AI route then
                               answers 428 until the seller agrees again.

Both writes are idempotent and append to the account's record
(services/ai_consent); nothing is ever edited in place. The work is
services/ai_consent; this file is who is asking and what a refusal says. It
never imports main (tests/test_a_patch_on_main_never_silently_misses.py).
"""
from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from .. import ratelimit
from ..config import log
from ..services import ai_consent, ai_guard
from . import deps

router = APIRouter()

# Answers per seller per 15 minutes: far above a seller tapping Agree and
# Withdraw, far below a script filling the record.
_WRITES_PER_WINDOW = 30


def _seller(request: Request) -> str:
    user_id = deps.uid(request)
    if not user_id:
        raise ai_guard.refuse(401, ai_guard.LOGIN_REQUIRED,
                              "Log in to change your AI settings.")
    if not ratelimit.check(f"ai-consent:{user_id}",
                           max_attempts=_WRITES_PER_WINDOW):
        raise deps.too_many(
            "Too many changes to your AI settings. Try again in a few "
            "minutes.", ratelimit.retry_after(
                f"ai-consent:{user_id}", max_attempts=_WRITES_PER_WINDOW))
    return user_id


def _text(payload: Optional[dict], key: str, limit: int) -> str:
    value = (payload or {}).get(key)
    return str(value).strip()[:limit] if isinstance(value, (str, int)) else ""


@router.get("/api/ai-consent")
def get_ai_consent(request: Request) -> dict:
    return ai_consent.status(deps.uid(request))


@router.post("/api/ai-consent")
def grant_ai_consent(request: Request, payload: Optional[dict] = None):
    user_id = _seller(request)
    shown = _text(payload, "version", 64)
    try:
        out = ai_consent.grant(user_id, shown,
                               platform=_text(payload, "platform", 16),
                               build=_text(payload, "build", 40))
    except ai_consent.VersionChanged as exc:
        return JSONResponse(status_code=409, content={
            "detail": str(exc), "code": "ai_consent_version_changed",
            "consent": exc.disclosure})
    log.info("ai consent: granted %s", out.get("version"))
    return out


@router.post("/api/ai-consent/revoke")
def revoke_ai_consent(request: Request, payload: Optional[dict] = None) -> dict:
    user_id = _seller(request)
    out = ai_consent.revoke(user_id, platform=_text(payload, "platform", 16),
                            build=_text(payload, "build", 40))
    log.info("ai consent: withdrawn")
    return out
