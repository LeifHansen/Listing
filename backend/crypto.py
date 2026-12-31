"""Encryption for the marketplace refresh tokens this app holds at rest.

A refresh token is a long-lived key to a seller's whole store: it mints access
tokens for as long as the connection lasts (eBay's for ~18 months), and those
tokens can list, revise, end, and read orders. Held in plaintext, one leaked
database dump hands over every connected account — and nothing about the leak
would look like an eBay event to the seller.

The scheme is deliberately dull:

  - Fernet (AES-128-CBC + HMAC-SHA256, authenticated), so a tampered value
    fails to decrypt rather than decrypting to something else.
  - Ciphertext is stored with an `enc:v1:` marker. Anything without it is a
    value written before this existed and is returned as-is, so the rows
    migrate as they are rewritten instead of needing a flag day.
  - The marker carries a version, so a future scheme can be told apart from
    this one without guessing.

## The key

`TOKEN_ENCRYPTION_KEY` (a Fernet key: `Fernet.generate_key()`) if set.
Otherwise one derived from `SECRET_KEY`, so this protects a self-hosted or
local deployment with no extra configuration — the same default-on posture the
rest of the app takes.

Setting `TOKEN_ENCRYPTION_KEY` later no longer costs anything. New values are
written under it; a value written under the derived key still reads (the
derived key stays a fallback, as long as `SECRET_KEY` is unchanged), and
`reencrypted` gives the storage layer its copy under the explicit key, so the
rows move across as they are used. Before this, setting the key -- which the
launch checklist suggested -- read every stored token as "" and disconnected
every seller at once.

**Changing a key that wrote a stored value makes that value unreadable**:
changing `TOKEN_ENCRYPTION_KEY` once it is set, or `SECRET_KEY` while any
value is still under the derived key. Sellers are not harmed beyond having to
reconnect (a decrypt failure reads as "not connected", never as an error
page), but it is a real cost.

## One key, one job

`SECRET_KEY` is the root of every other secret here, and no job uses it
directly any more: each takes its own key from `purpose_key`, an HKDF
derivation labelled with the job. A value made for one job -- a session
token, a connect ticket, an OAuth state -- therefore never verifies as
another, whatever shape it has. The refresh-token key above was always
derived this way, under its own label (`_INFO`).
"""
from __future__ import annotations

import base64

from cryptography.fernet import Fernet, InvalidToken, MultiFernet
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from . import config
from .config import log

_PREFIX = "enc:v1:"
# Ties the derived key to this purpose: the same SECRET_KEY used for a
# different job later derives a different key, so one compromise is not both.
#
# DO NOT rename this to match the product. It is not a label -- it is an input
# to the key derivation, and every refresh token in the database was encrypted
# under the key it produces. A different string is a different key, `decrypt`
# returns "" rather than raising (see below), and the result is every
# connected seller silently signed out of every marketplace with nothing
# logged as an error. Moving it needs a migration that re-encrypts the stored
# rows first. Pinned by tests/test_the_rename_stops_at_stored_data.py.
_INFO = b"quickflip/marketplace-refresh-token/v1"

# The cipher every value is written with, and the one that reads them: the
# writing key first, then the derived key as a fallback (MultiFernet).
_fernet: Fernet | None = None
_reader: MultiFernet | None = None


def _derived_key(secret: str) -> bytes:
    raw = HKDF(algorithm=hashes.SHA256(), length=32, salt=None,
               info=_INFO).derive(secret.encode())
    return base64.urlsafe_b64encode(raw)


def explicit_key_problem() -> str:
    """Why TOKEN_ENCRYPTION_KEY cannot be used, or "" (unset counts as fine).

    A value that is not a Fernet key is IGNORED, with this said at boot and
    in the diagnostics: refusing to start would take the app down over a
    typo, and using it is impossible. Ignoring it leaves the derived key in
    charge, which is where every stored token already is."""
    explicit = (config.TOKEN_ENCRYPTION_KEY or "").strip()
    if not explicit:
        return ""
    try:
        Fernet(explicit.encode())
    except (ValueError, TypeError):
        return ("TOKEN_ENCRYPTION_KEY is not a Fernet key (32 url-safe "
                "base64-encoded bytes), so it is ignored and tokens stay "
                "under the key derived from SECRET_KEY.")
    return ""


def explicit_key_in_use() -> bool:
    """Is the refresh-token key separate from SECRET_KEY?"""
    return bool((config.TOKEN_ENCRYPTION_KEY or "").strip()) and not explicit_key_problem()


def _ciphers() -> tuple[Fernet, MultiFernet]:
    global _fernet, _reader
    if _fernet is None or _reader is None:
        derived = Fernet(_derived_key(config.SECRET_KEY))
        problem = explicit_key_problem()
        if problem:
            log.error("crypto: %s", problem)
        if explicit_key_in_use():
            explicit = Fernet(config.TOKEN_ENCRYPTION_KEY.strip().encode())
            _fernet, _reader = explicit, MultiFernet([explicit, derived])
        else:
            _fernet, _reader = derived, MultiFernet([derived])
    return _fernet, _reader


def _cipher() -> Fernet:
    """The key new values are written under."""
    return _ciphers()[0]


# --- one key per job -----------------------------------------------------------

_purpose_keys: dict[tuple[str, str], bytes] = {}


def purpose_key(purpose: str) -> bytes:
    """The key for one job, derived from SECRET_KEY: HKDF-SHA256 with the
    label `thryft/<purpose>/v1`. 32 bytes; the same purpose and secret always
    give the same key, and nothing made with one purpose's key verifies
    under another's.

    The label is an input to the derivation, like _INFO: renaming a purpose
    invalidates whatever was signed under it (for a session, a sign-out)."""
    secret = config.SECRET_KEY
    key = _purpose_keys.get((secret, purpose))
    if key is None:
        if len(_purpose_keys) > 64:  # tests swap SECRET_KEY; keep this small
            _purpose_keys.clear()
        key = HKDF(algorithm=hashes.SHA256(), length=32, salt=None,
                   info=b"thryft/" + purpose.encode() + b"/v1").derive(secret.encode())
        _purpose_keys[(secret, purpose)] = key
    return key


def is_encrypted(value: str) -> bool:
    return (value or "").startswith(_PREFIX)


def encrypt(value: str) -> str:
    """Ciphertext for `value`, or `value` unchanged when there is nothing to
    protect (an empty string is how a disconnect is recorded)."""
    if not value:
        return value
    if is_encrypted(value):
        return value  # already ours; never double-wrap
    return _PREFIX + _cipher().encrypt(value.encode()).decode()


def decrypt(value: str) -> str:
    """The plaintext behind `value`.

    A value with no marker predates this module and is returned as-is. A value
    that will not decrypt — the key changed, or the row was tampered with —
    returns "" rather than raising: every caller reads a refresh token to
    decide whether the account is connected, so "" routes the seller to
    reconnect, while an exception here would take down whatever page asked.
    """
    if not is_encrypted(value):
        return value or ""
    try:
        return _ciphers()[1].decrypt(value[len(_PREFIX):].encode()).decode()
    except (InvalidToken, ValueError, TypeError) as exc:
        log.warning("crypto: a stored token could not be decrypted (%s) — "
                    "treating the account as disconnected. If "
                    "TOKEN_ENCRYPTION_KEY or SECRET_KEY changed, affected "
                    "sellers must reconnect.", type(exc).__name__)
        return ""


def reencrypted(value: str) -> str:
    """`value` written under the current key, when it reads only under the
    fallback -- the storage layer's cue to save the returned value in its
    place, so a row moves to TOKEN_ENCRYPTION_KEY the first time it is used
    after that key is set. "" when there is nothing to do: the value is
    plaintext, empty, already under the current key, or unreadable."""
    if not is_encrypted(value):
        return ""
    body = value[len(_PREFIX):].encode()
    writer, reader = _ciphers()
    try:
        writer.decrypt(body)
        return ""
    except (InvalidToken, ValueError, TypeError):
        pass
    try:
        return _PREFIX + reader.rotate(body).decode()
    except (InvalidToken, ValueError, TypeError):
        return ""


def reset_cache() -> None:
    """Forget the derived ciphers. For tests that change the key."""
    global _fernet, _reader
    _fernet = None
    _reader = None
    _purpose_keys.clear()
