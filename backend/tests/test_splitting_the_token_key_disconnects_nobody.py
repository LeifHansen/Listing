"""Giving the refresh-token key its own secret must not disconnect anyone.

SECRET_KEY signed sessions, connect tickets and the OAuth state, and derived
the key that encrypts every seller's marketplace refresh token. The launch
checklist suggested setting TOKEN_ENCRYPTION_KEY to separate them -- and
measured, a token stored under the derived key then decrypted to "", which
the app reads as "not connected": following that advice on the live database
would have signed every seller out of eBay at once, with nothing logged as
an error (AU-13).

Now the derived key stays a fallback when the explicit one is set, new
values go under the explicit key, and the storage layer is handed each old
value re-encrypted the first time it is read. The other jobs each take a
key of their own (purpose_key), so nothing made for one verifies as another.
"""
from __future__ import annotations

import base64

import pytest
from cryptography.fernet import Fernet

from backend import config, crypto

# Encrypted by backend/crypto.py as it stood before this change (b8a7d4b),
# run unmodified, under OLD_SECRET with no TOKEN_ENCRYPTION_KEY: the form of
# every refresh token in the production database today. A made-up token.
OLD_SECRET = "a-secret-from-before-the-keys-were-split"
STORED_BEFORE = (
    "enc:v1:gAAAAABrKFeKuAMsdJRWG18MolwGYCeQpG-ZX_liGI7uGXNF41G_OOhwVbKGIOF1EQ"
    "b3JE8zuE5iVCOtAyVqq32_xb3FUd1-_3QgzNl3Oss8kVi745RDeRYInnToKQfXz9-dnfGJZj"
    "Dkem7Z-ZHUF9_XtjYTRYsueQ==")
PLAINTEXT = "v^1.1#i^1#f^0#r^1#a-refresh-token-stored-before-the-split"


@pytest.fixture(autouse=True)
def _keys(monkeypatch):
    monkeypatch.setattr(config, "SECRET_KEY", OLD_SECRET)
    monkeypatch.setattr(config, "TOKEN_ENCRYPTION_KEY", "")
    crypto.reset_cache()
    yield
    crypto.reset_cache()


def _split(monkeypatch) -> str:
    key = Fernet.generate_key().decode()
    monkeypatch.setattr(config, "TOKEN_ENCRYPTION_KEY", key)
    crypto.reset_cache()
    return key


def test_a_token_stored_before_the_change_still_reads():
    assert crypto.decrypt(STORED_BEFORE) == PLAINTEXT


def test_it_still_reads_once_the_token_key_is_split_off(monkeypatch):
    _split(monkeypatch)

    assert crypto.decrypt(STORED_BEFORE) == PLAINTEXT


def test_the_first_read_hands_back_a_copy_under_the_new_key(monkeypatch):
    """Re-encrypt on use: the storage layer saves this in the row's place."""
    key = _split(monkeypatch)

    fresh = crypto.reencrypted(STORED_BEFORE)

    assert fresh.startswith("enc:v1:") and fresh != STORED_BEFORE
    assert Fernet(key.encode()).decrypt(fresh[len("enc:v1:"):].encode()).decode() == PLAINTEXT
    assert crypto.decrypt(fresh) == PLAINTEXT
    # and once moved, there is nothing more to do
    assert crypto.reencrypted(fresh) == ""


def test_nothing_is_rewritten_while_the_key_is_not_split():
    assert crypto.reencrypted(STORED_BEFORE) == ""
    assert crypto.reencrypted("legacy-plaintext-token") == ""
    assert crypto.reencrypted("") == ""


def test_a_token_written_after_the_split_needs_only_the_new_key(monkeypatch):
    """So once every row has moved, SECRET_KEY alone opens none of them."""
    key = _split(monkeypatch)
    stored = crypto.encrypt(PLAINTEXT)

    assert Fernet(key.encode()).decrypt(stored[len("enc:v1:"):].encode()).decode() == PLAINTEXT
    monkeypatch.setattr(config, "SECRET_KEY", "a-rotated-secret-key-0123456789abcdef")
    crypto.reset_cache()
    assert crypto.decrypt(stored) == PLAINTEXT


def test_a_wrong_explicit_key_still_reads_as_disconnected(monkeypatch):
    _split(monkeypatch)
    stored = crypto.encrypt(PLAINTEXT)
    _split(monkeypatch)  # a different key than the one that wrote it

    assert crypto.decrypt(stored) == ""
    assert crypto.reencrypted(stored) == ""


def test_a_key_that_is_not_a_fernet_key_is_ignored_not_a_mass_disconnect(monkeypatch):
    monkeypatch.setattr(config, "TOKEN_ENCRYPTION_KEY", "paste-the-key-here")
    crypto.reset_cache()

    assert crypto.explicit_key_problem()
    assert not crypto.explicit_key_in_use()
    assert crypto.decrypt(STORED_BEFORE) == PLAINTEXT
    assert crypto.decrypt(crypto.encrypt(PLAINTEXT)) == PLAINTEXT


def test_each_job_has_a_key_of_its_own():
    jobs = ["session", "connect-ticket", "oauth-state"]
    keys = [crypto.purpose_key(job) for job in jobs]

    assert len(set(keys)) == len(jobs)
    assert all(len(k) == 32 for k in keys)
    assert OLD_SECRET.encode() not in keys
    assert crypto.purpose_key("session") == crypto.purpose_key("session")
    token_key = base64.urlsafe_b64decode(crypto._derived_key(OLD_SECRET))
    assert token_key not in keys


def test_a_jobs_key_follows_the_secret(monkeypatch):
    before = crypto.purpose_key("session")
    monkeypatch.setattr(config, "SECRET_KEY", "another-secret-0123456789abcdef0123")

    assert crypto.purpose_key("session") != before


# --- what the operator is told ---------------------------------------------------

def test_the_operator_can_see_how_the_keys_are_kept(monkeypatch, dbmod):
    pytest.importorskip("fastapi")
    pytest.importorskip("anthropic")
    pytest.importorskip("PIL")
    from fastapi.testclient import TestClient

    from backend import main

    monkeypatch.setattr(main, "db", dbmod)
    monkeypatch.setattr(config, "ADMIN_TOKEN", "s3cret")
    client = TestClient(main.app)

    def diagnostics():
        return client.get("/api/admin/diagnostics",
                          headers={"x-admin-token": "s3cret"}).json()

    body = diagnostics()
    assert body["secret_key_long_enough"] is True
    assert body["token_key_separate"] is False

    _split(monkeypatch)
    monkeypatch.setattr(config, "SECRET_KEY", "eleven-byte")
    body = diagnostics()
    assert body["secret_key_long_enough"] is False
    assert body["token_key_separate"] is True


def test_production_says_when_the_token_key_cannot_be_used(monkeypatch):
    monkeypatch.setattr(config, "IS_PRODUCTION", True)
    monkeypatch.setattr(config, "TOKEN_ENCRYPTION_KEY", "paste-the-key-here")
    assert any(w.startswith("TOKEN_ENCRYPTION_KEY is not a Fernet key")
               for w in config.config_warnings())

    monkeypatch.setattr(config, "TOKEN_ENCRYPTION_KEY", Fernet.generate_key().decode())
    assert not any("TOKEN_ENCRYPTION_KEY is not" in w for w in config.config_warnings())
