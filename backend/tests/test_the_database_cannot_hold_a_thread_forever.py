"""A database that stops answering cannot hold a thread, or the boot, for ever.

Only the TCP connect toward PostgreSQL was bounded (connect_timeout=3).
Measured on PostgreSQL 16 through the app's own engine: statement_timeout,
lock_timeout and idle_in_transaction_session_timeout were all 0 in force, a
`pg_sleep(6)` ran to completion, and one idle-in-transaction session holding
a plain read lock on `ebay_accounts` kept the boot's ALTER TABLE waiting for
as long as it was held. The boot holds `_engine_lock` while it migrates, so
every other database caller waited behind it, and an unrelated reader of the
same table queued behind the waiting ALTER. Nothing in the app would ever
have given up; /api/health (async, no database) stayed green throughout.

What is pinned here:

  * a PostgreSQL engine gets libpq socket bounds (keepalives, a TCP user
    timeout) so a peer that vanishes is noticed in seconds, not when the
    kernel gives up;
  * on a direct endpoint, the three timeouts travel as the connection's
    startup options;
  * a pooled endpoint (Neon's "-pooler" host, or DB_POOLED) gets no startup
    options, which a pooler may refuse outright, and sets the same timeouts
    at the start of every transaction instead;
  * the timeouts can be tuned, a value that is not a number costs its
    default, and one the server would refuse is held to its ceiling;
  * a SQLite engine gets none of it: it rejects every libpq keyword;
  * the boot's DDL waits a few seconds at most for a lock on PostgreSQL, and
    is never cut short by the statement timeout (an index build can be long).
"""
from __future__ import annotations

import logging

import pytest
from sqlalchemy import event

DIRECT = ("postgresql://app:pw@ep-quiet-sun-123456.us-east-2.aws.neon.tech"
          "/thryft?sslmode=require")
POOLED = ("postgresql://app:pw@ep-quiet-sun-123456-pooler.us-east-2.aws.neon.tech"
          "/thryft?sslmode=require")
SOCKET_BOUNDS = {"connect_timeout": 3, "keepalives": 1, "keepalives_idle": 30,
                 "keepalives_interval": 10, "keepalives_count": 3,
                 "tcp_user_timeout": 20000}


@pytest.fixture()
def engine_for(dbmod, monkeypatch):
    """Build the engine for a URL and return (create_engine's arguments,
    the engine). The engine is real but never connects: the boot's DDL is
    taken out, so no test here reaches for a network. It still needs the
    driver installed: building a psycopg engine imports it."""
    pytest.importorskip("psycopg")
    calls: list[dict] = []
    real = dbmod.create_engine

    def _capture(url, **kwargs):
        calls.append({"url": url, **kwargs})
        return real(url, **kwargs)

    monkeypatch.setattr(dbmod, "create_engine", _capture)
    monkeypatch.setattr(dbmod.Base.metadata, "create_all", lambda *_a, **_k: None)
    monkeypatch.setattr(dbmod, "_MIGRATIONS", ())
    monkeypatch.setattr(dbmod, "_note_timeouts", lambda _engine: None)

    def _build(url: str):
        monkeypatch.setattr(dbmod.config, "DATABASE_URL", url)
        dbmod._engine, dbmod._initialized = None, False
        engine = dbmod._get_engine()
        return calls[-1], engine

    yield _build
    if dbmod._engine is not None:
        dbmod._engine.dispose()
    dbmod._engine, dbmod._initialized = None, False


def _options(args: dict) -> dict[str, str]:
    """`-c name=value -c ...` as a dict."""
    words = args["connect_args"].get("options", "").split()
    return dict(w.split("=", 1) for w in words if "=" in w and w != "-c")


def test_a_direct_endpoint_gets_socket_bounds_and_timeouts(engine_for,
                                                           monkeypatch):
    monkeypatch.delenv("DB_POOLED", raising=False)
    args, engine = engine_for(DIRECT)

    for name, value in SOCKET_BOUNDS.items():
        assert args["connect_args"].get(name) == value, name
    assert _options(args) == {"statement_timeout": "30000",
                              "lock_timeout": "10000",
                              "idle_in_transaction_session_timeout": "60000"}
    assert not event.contains(engine, "begin", _hook())


def _hook():
    """The per-transaction hook, as the reloaded module has it now."""
    from backend import db
    return db._timeouts_for_this_transaction


def test_a_pooled_endpoint_sets_them_per_transaction_instead(engine_for,
                                                             monkeypatch):
    monkeypatch.delenv("DB_POOLED", raising=False)
    args, engine = engine_for(POOLED)

    for name, value in SOCKET_BOUNDS.items():
        assert args["connect_args"].get(name) == value, name
    assert "options" not in args["connect_args"], (
        "a pooler may refuse the startup options outright")
    assert event.contains(engine, "begin", _hook())


def test_the_switch_decides_when_the_host_name_cannot(engine_for, monkeypatch):
    monkeypatch.setenv("DB_POOLED", "1")
    args, engine = engine_for(DIRECT)
    assert "options" not in args["connect_args"]
    assert event.contains(engine, "begin", _hook())

    monkeypatch.setenv("DB_POOLED", "0")
    args, engine = engine_for(POOLED)
    assert "statement_timeout" in _options(args)
    assert not event.contains(engine, "begin", _hook())


def test_each_pooled_transaction_sets_all_three_for_itself_only(dbmod,
                                                                monkeypatch):
    sent: list[str] = []

    class _Conn:
        def exec_driver_sql(self, sql, *_a):
            sent.append(sql)

    monkeypatch.setenv("DB_STATEMENT_TIMEOUT_MS", "5000")
    dbmod._timeouts_for_this_transaction(_Conn())

    [sql] = sent
    assert "set_config('statement_timeout', '5000', true)" in sql
    assert "set_config('lock_timeout', '10000', true)" in sql
    assert "set_config('idle_in_transaction_session_timeout', '60000', true)" in sql


def test_the_timeouts_can_be_tuned_and_nonsense_costs_the_default(
        engine_for, monkeypatch):
    monkeypatch.delenv("DB_POOLED", raising=False)
    monkeypatch.setenv("DB_STATEMENT_TIMEOUT_MS", "120000")
    monkeypatch.setenv("DB_LOCK_TIMEOUT_MS", "ten seconds")
    monkeypatch.setenv("DB_IDLE_TX_TIMEOUT_MS", "0")
    args, _engine = engine_for(DIRECT)
    assert _options(args) == {"statement_timeout": "120000",
                              "lock_timeout": "10000",
                              "idle_in_transaction_session_timeout": "0"}


def test_a_value_the_server_would_refuse_cannot_cost_the_database(
        dbmod, engine_for, monkeypatch):
    """PostgreSQL takes at most 2147483647 ms for each of the three. Past
    that, measured on PostgreSQL 16: 1e12 made the server refuse every
    connection on a direct host and every transaction on a pooled one, and
    "inf" stopped the engine being built at all. One mistyped knob cost the
    whole database; now it is held to the ceiling, which is "no limit" in
    practice."""
    monkeypatch.delenv("DB_POOLED", raising=False)
    monkeypatch.setenv("DB_STATEMENT_TIMEOUT_MS", "1e12")
    monkeypatch.setenv("DB_LOCK_TIMEOUT_MS", "inf")
    monkeypatch.setenv("DB_IDLE_TX_TIMEOUT_MS", "-5")
    args, _engine = engine_for(DIRECT)
    assert _options(args) == {"statement_timeout": "2147483647",
                              "lock_timeout": "2147483647",
                              "idle_in_transaction_session_timeout": "0"}

    monkeypatch.setenv("DB_POOLED", "1")
    engine_for(DIRECT)
    sql = dbmod._per_transaction_sql
    assert "set_config('statement_timeout', '2147483647', true)" in sql
    assert "set_config('lock_timeout', '2147483647', true)" in sql


def test_options_already_in_the_url_are_kept(engine_for, monkeypatch):
    """Neon's own routing parameter for clients without SNI travels in
    `options` too; connect_args replace the URL's value, so ours are added
    to it rather than put in its place."""
    monkeypatch.delenv("DB_POOLED", raising=False)
    args, _engine = engine_for(DIRECT + "&options=endpoint%3Dep-quiet-sun-123456")
    assert args["connect_args"]["options"].startswith(
        "endpoint=ep-quiet-sun-123456 ")
    assert _options(args)["statement_timeout"] == "30000"


def test_sqlite_gets_no_libpq_arguments(dbmod, monkeypatch):
    calls: list[dict] = []
    real = dbmod.create_engine

    def _capture(url, **kwargs):
        calls.append(kwargs)
        return real(url, **kwargs)

    monkeypatch.setattr(dbmod, "create_engine", _capture)
    dbmod._engine, dbmod._initialized = None, False
    engine = dbmod._get_engine()
    assert calls and calls[-1]["connect_args"] == {}
    assert not event.contains(engine, "begin", dbmod._timeouts_for_this_transaction)


def test_boot_ddl_waits_seconds_for_a_lock_on_postgres_only(dbmod):
    sent: list[str] = []

    class _Dialect:
        name = "postgresql"

    class _Conn:
        dialect = _Dialect()

        def exec_driver_sql(self, sql, *_a):
            sent.append(sql)

    dbmod._bound_boot_ddl(_Conn())
    [sql] = sent
    assert "set_config('lock_timeout', '5s', true)" in sql
    assert "set_config('statement_timeout', '0', true)" in sql

    sent.clear()
    _Dialect.name = "sqlite"
    dbmod._bound_boot_ddl(_Conn())
    assert sent == []


def test_every_boot_statement_is_bounded(dbmod, monkeypatch):
    bounded: list[object] = []
    monkeypatch.setattr(dbmod, "_bound_boot_ddl", bounded.append)
    dbmod._engine, dbmod._initialized = None, False
    assert dbmod._get_engine() is not None
    assert len(bounded) == len(dbmod._MIGRATIONS)


def test_the_timeouts_in_force_are_noted_at_boot(dbmod, caplog):
    """"Are the timeouts in force" has to be answerable rather than assumed:
    a pooler can drop the startup options without saying so."""
    dbmod._engine, dbmod._initialized = None, False
    with caplog.at_level(logging.INFO, logger="thryft"):
        dbmod._get_engine()
    seen = dbmod.timeouts_in_force()
    assert seen["dialect"] == "sqlite"
    assert seen["statement_timeout"] is None, "SQLite has no such setting"


def test_a_statement_already_in_place_is_not_sent_on_postgres(dbmod):
    """An ALTER TABLE takes the table's strongest lock even when it then
    answers "already exists", so every boot used to queue behind any open
    transaction on users, listings or ebay_accounts. What the catalog says
    is already there is not sent; what it cannot tell is sent as before."""
    columns = {("users", "role"): ("character varying", 16),
               ("ebay_accounts", "refresh_token"): ("character varying", 4096),
               ("marketplace_accounts", "refresh_token"): ("character varying", 2048),
               ("users", "prefs"): ("json", None)}
    indexes = {"ix_listings_status"}

    class _Result:
        def __init__(self, row):
            self._row = row

        def first(self):
            return self._row

    class _Conn:
        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

        def execute(self, clause, params):
            if "pg_indexes" in str(clause):
                return _Result((1,) if params["i"] in indexes else None)
            return _Result(columns.get((params["t"], params["c"])))

    class _Dialect:
        name = "postgresql"

    class _Engine:
        dialect = _Dialect()

        def connect(self):
            return _Conn()

    pg = _Engine()
    in_place = dbmod._already_in_place
    assert in_place(pg, "ALTER TABLE users ADD COLUMN role VARCHAR(16) DEFAULT 'user'")
    assert in_place(pg, "ALTER TABLE users ADD COLUMN prefs JSON")
    assert not in_place(pg, "ALTER TABLE users ADD COLUMN disabled_at "
                            "TIMESTAMP WITH TIME ZONE")
    assert in_place(pg, "ALTER TABLE ebay_accounts ALTER COLUMN refresh_token "
                        "TYPE VARCHAR(4096)")
    assert not in_place(pg, "ALTER TABLE marketplace_accounts ALTER COLUMN "
                            "refresh_token TYPE VARCHAR(8192)"), "still to widen"
    assert in_place(pg, "CREATE INDEX IF NOT EXISTS ix_listings_status "
                        "ON listings (status)")
    assert not in_place(pg, "CREATE INDEX IF NOT EXISTS ix_listings_user_updated "
                            "ON listings (user_id, updated_at, id)")
    assert not in_place(pg, "UPDATE users SET role = 'user' WHERE role IS NULL"), (
        "a statement it cannot read is sent")

    _Dialect.name = "sqlite"
    assert not in_place(pg, "ALTER TABLE users ADD COLUMN role VARCHAR(16)"), (
        "SQLite keeps its own already-applied answers")
