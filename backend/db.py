"""Postgres (Neon) persistence via SQLAlchemy - optional and resilient.

If DATABASE_URL is unset, every function is a safe no-op and the app runs
purely off the filesystem store. When a DB is configured, listing drafts are
persisted durably so they survive restarts and power a "My Listings" history
(the foundation for the web + mobile product).

Design rule: a database problem must NEVER break a request. Writes swallow
errors (and log); reads return empty/None on failure. Use db_status() to see
whether the DB is actually reachable.
"""
from __future__ import annotations

import copy
import datetime as _dt
import threading
import time as _time
import uuid as _uuid
from typing import Optional, Sequence

from sqlalchemy import (DateTime, Float, Index, JSON, String, UniqueConstraint,
                        and_, create_engine, delete, func, or_, select, text,
                        update)
from sqlalchemy import BigInteger  # ai-guard: AiUsage.micros
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column

from . import config, crypto
from .config import log
# Re-exported so callers can keep saying db.StorageUnavailable. It is DEFINED
# in errors.py because reloading this module would otherwise mint a new class
# and silently unbind main.py's exception handler — see errors.py.
from .errors import StorageUnavailable  # noqa: F401

_engine = None
# The engine whose tables _get_engine() has built: the engine ITSELF, not True.
# A bare flag said "built" without saying for which engine, and the test suite
# swaps engines -- a fixture points this module at a fresh SQLite file by
# clearing _engine and this. A thread left over from an earlier test, midway
# through building the old engine's schema, finished after that reset and put
# the flag back; the next caller then made an engine for the new file, read
# "built" and skipped create_all, and every query on it said "no such table".
# Nothing in production swaps engines, but the check costs one `is`.
# (test_a_schema_built_for_another_database_does_not_count.py)
_initialized = False
# _get_engine() assigns _engine BEFORE create_all() has finished, so an
# unguarded second caller saw a non-None engine, found _initialized still
# False, and issued create_all() concurrently -- both emitting plain CREATE
# TABLE, so the loser raises. Startup now has three daemons that reach the DB
# within microseconds of each other (db-status, reclaim's orphan sweep) plus
# the first request, which is exactly the race. Serialize the init; the fast
# path below skips the lock once it is warm.
_engine_lock = threading.Lock()


class Base(DeclarativeBase):
    pass


class User(Base):
    __tablename__ = "users"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    email: Mapped[str] = mapped_column(String(255), unique=True, index=True)
    password_hash: Mapped[str] = mapped_column(String(255))
    display_name: Mapped[str] = mapped_column(String(80), default="")
    # Sessions issued before this instant are refused. It is how "log out
    # everywhere" is possible at all: the session JWT is self-contained and
    # lives 30 days, so without somewhere to record a cancellation, a token
    # that leaks stays good for the rest of the month and clearing the cookie
    # only affects the browser doing the clearing.
    #
    # A stamp on this row rather than a token blocklist, because this row is
    # ALREADY read on every authenticated request (auth.current_user resolves
    # the subject to a user dict). A revocation check that costs an extra
    # round trip is one that gets skipped under load, and a blocklist has to
    # be kept, expired, and consulted -- and fails open when its store is
    # unreachable. NULL means nothing has ever been revoked.
    sessions_valid_from: Mapped[Optional[_dt.datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True)
    # When this account last spent the eBay per-item sweeps. It rations a
    # DAILY allowance that belongs to the whole application, so the mark has
    # to outlive the process that made it: in memory alone, every deploy or
    # OOM re-armed a ~100-call sweep for every account with a tab open. See
    # services/sync_guard. NULL means this account has never swept.
    last_sweep_at: Mapped[Optional[_dt.datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True)
    # New-listing defaults (package weight/dims, quantity, condition, …) that
    # pre-fill every AI draft so repeat sellers stop re-typing them.
    prefs: Mapped[Optional[dict]] = mapped_column(JSON, nullable=True)
    # "user" or "superadmin" — who may open the operator console. Written only
    # by scripts/grant_superadmin.py; no route writes it. Read with
    # `or "user"`: rows on deployments older than the column answer None.
    role: Mapped[str] = mapped_column(String(16), default="user")
    # Set = locked out. Login refuses and auth.current_user drops live
    # sessions at the same chokepoint a revocation does. NULL = active, which
    # is every account on the day this ships. WITH TIME ZONE for the same
    # reason as sessions_valid_from.
    disabled_at: Mapped[Optional[_dt.datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True)
    # Sessions this account logged out of, as [sid, until] pairs: the
    # session's id (auth.session_id) and the epoch second after which no
    # token of it can be valid anyway. On this row because the row is
    # already read on every authenticated request, for the same reason as
    # sessions_valid_from. Kept short (revoke_session): past
    # REVOKED_SESSIONS_KEPT the account's generation moves on instead, and a
    # new generation empties it. NULL = none.
    revoked_sids: Mapped[Optional[list]] = mapped_column(JSON, nullable=True)
    created_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))


class EbayAccount(Base):
    __tablename__ = "ebay_accounts"

    user_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    # Holds ciphertext (backend/crypto.py), ~1.5x the plaintext token.
    refresh_token: Mapped[str] = mapped_column(String(4096), default="")
    # eBay's IMMUTABLE account id, from the Identity API. The username above
    # is a display name the seller can change, so it cannot be the tenancy
    # key: a rename orphans the row, and a renamed-then-reused handle can
    # match the WRONG user. Account-deletion notices identify the account by
    # this id and nothing else, so without it a notice cannot be resolved to
    # the data it is asking us to erase.
    ebay_user_id: Mapped[str] = mapped_column(String(64), index=True, default="")
    ebay_username: Mapped[str] = mapped_column(String(128), default="")
    ebay_email: Mapped[str] = mapped_column(String(255), default="")
    fulfillment_policy_id: Mapped[str] = mapped_column(String(64), default="")
    payment_policy_id: Mapped[str] = mapped_column(String(64), default="")
    return_policy_id: Mapped[str] = mapped_column(String(64), default="")
    merchant_location_key: Mapped[str] = mapped_column(String(64), default="")
    ship_from_postal: Mapped[str] = mapped_column(String(16), default="")
    # The OAuth scopes the app asked for when this connection was made
    # (config.EBAY_OAUTH_SCOPES at the callback). eBay grants the list whole
    # or refuses the consent, and a token refresh keeps exactly what was first
    # granted, so this is what the connection's tokens can do. NULL for a
    # connection made before it was recorded, which asked for none of the
    # newer APIs' scopes (PB-13). Read by services/listing_shadow.
    granted_scopes: Mapped[Optional[list]] = mapped_column(JSON, nullable=True)
    updated_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))


class MarketplaceAccount(Base):
    """One row per (user, marketplace) connection for every marketplace other
    than eBay — eBay predates this table and stays on ebay_accounts; the
    provider layer hides the split. Marketplace-specific settings (Etsy's
    shop id / shipping profile / return policy defaults, etc.) ride the JSON
    column so future fields need no migration."""

    __tablename__ = "marketplace_accounts"

    user_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    marketplace: Mapped[str] = mapped_column(String(32), primary_key=True)
    refresh_token: Mapped[str] = mapped_column(String(8192), default="")
    external_username: Mapped[str] = mapped_column(String(128), default="")
    external_id: Mapped[str] = mapped_column(String(64), default="")
    settings: Mapped[Optional[dict]] = mapped_column(JSON, nullable=True)
    updated_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))


class DeletionNotice(Base):
    """One row per eBay account-deletion notification we have accepted.

    eBay requires that an application storing eBay data process account
    deletion/closure notices. Acknowledging one is a promise that the erasure
    will happen, so the promise has to outlive the request: the row is written
    inside the request, and the purge runs against it afterwards. A crash
    between the two leaves a row in 'pending', which is recoverable — the
    alternative, a 200 with nothing recorded, is not, because eBay stops
    resending once acknowledged.

    `notification_id` is the primary key, which is what makes redelivery
    idempotent: eBay resends until it gets a 2xx, so the same notice arrives
    more than once as a matter of routine, not as an error.
    """

    __tablename__ = "ebay_deletion_notices"

    notification_id: Mapped[str] = mapped_column(String(128), primary_key=True)
    # eBay's immutable account id from notification.data.userId. This is the
    # only identifier the notice carries that we can resolve; username is
    # mutable and eiasToken is legacy.
    ebay_user_id: Mapped[str] = mapped_column(String(64), index=True, default="")
    # pending | done | no_match | failed
    state: Mapped[str] = mapped_column(String(16), default="pending", index=True)
    attempts: Mapped[int] = mapped_column(default=0)
    # Deliberately NOT the payload: it is personal data about someone who has
    # just asked to be erased. Only a digest, so a redelivery can be compared
    # without retaining what it said.
    payload_digest: Mapped[str] = mapped_column(String(64), default="")
    last_error: Mapped[str] = mapped_column(String(255), default="")
    received_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))
    completed_at: Mapped[Optional[_dt.datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True)
    # When a failed notice is next tried. NULL means now, which is where
    # every notice starts; see erasure_retry_delay.
    next_attempt_at: Mapped[Optional[_dt.datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True)


class MediaPurge(Base):
    """Photos a deleted account still owns in storage, until they don't.

    Deleting an account drops the rows and then erases the photos — the local
    directory and the R2 prefix — in a background pass. Nothing recorded that
    the pass was owed, so a deploy, a restart or a crash part-way through left
    the rest of the seller's photos in the bucket indefinitely, with the rows
    that named them already gone. Nothing would ever look for them again, and
    the app had already said they were deleted.

    The row is written inside delete_user's own transaction. That is the whole
    point: either the rows go and the debt is recorded, or neither happens.
    Recording afterwards leaves a window where the listings are gone and the
    obligation is not written down, which is precisely the state that cannot
    be detected later.

    Rows are deleted on success, so the table is a work queue and its size is
    the backlog. A row that keeps failing keeps its row — there is no
    give-up count, because nothing else remembers these objects exist — but
    not its place: it waits longer between tries and goes behind rows that
    have been tried less (see pending_media_purges).
    """

    __tablename__ = "media_purges"

    # The listing id, which is also the session id the photos live under.
    listing_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    # Kept only for operator triage ("whose deletion is stuck?"). The user row
    # is already gone; this is an opaque id, not personal data.
    user_id: Mapped[str] = mapped_column(String(64), default="", index=True)
    attempts: Mapped[int] = mapped_column(default=0)
    last_error: Mapped[str] = mapped_column(String(255), default="")
    requested_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))
    # When a purge that failed is next tried. NULL means now, which is where
    # every row starts; see erasure_retry_delay.
    next_attempt_at: Mapped[Optional[_dt.datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True)


# A Shop Mode scan, before the seller has decided to buy the thing in their
# hand. It is a real row -- written by /api/identify so the session id is bound
# to its owner at scan time, which is what keeps a leaked id from being claimed
# by another account -- but it is NOT a listing, and the seller never asked for
# it. Scanning ten items on a thrift-store run and buying two used to leave
# eight phantom drafts in the Sell pipeline, because identify wrote them with
# status="draft" and every drafts filter in the app counts that.
#
# "Buy" promotes the row to "unlisted" (the Finds tab), which is the first
# point the seller has asked for anything. Until then the seller-facing reads
# leave it out: see `list_listings`, which excludes it BY DEFAULT rather than
# by an allowlist of the statuses each caller wants. Same reasoning as
# LIST_OMITTED_LISTING_FIELDS in main -- an omission list fails by showing a
# row it should have hidden, on every surface that forgot to filter (the grid,
# the counts, the CSV, insights, finish-all), and that failure looks like the
# seller's own data. Defaulting the other way fails by hiding a row from a
# caller that wanted it, which is visible and local.
SCANNED = "scanned"


class ListingRecord(Base):
    __tablename__ = "listings"
    # The operator console groups the whole table by status on every Overview
    # load, and the per-status counts back the seller-facing tabs too. Same
    # rule as ix_notifications_user_unread: declared on the model so both
    # schema sources (create_all and alembic) can see it exists.
    #
    # The second one is the shape of `list_listings`, which is the query
    # behind nearly every seller-facing screen: filter on user_id, order by
    # (updated_at DESC, id DESC), take a page. user_id alone stops at the
    # filter — the sort that follows it is over every listing the seller
    # owns, on every page load and every "next page", so it costs the most
    # for exactly the sellers who have the most (LIST_CAP is 3,000). The
    # three columns in this order let the same scan answer the ordering and
    # stop at the LIMIT. `id` is in it because the keyset cursor breaks ties
    # on it: timestamps collide readily, since an import writes a whole
    # store in one pass.
    #
    # Every other keyset-paginated table here already has its composite —
    # ix_notifications_user_unread, ix_error_events_last_seen,
    # ix_admin_audit_created. This is the largest and hottest table in the
    # app and was the one without.
    __table_args__ = (
        Index("ix_listings_status", "status"),
        Index("ix_listings_user_updated", "user_id", "updated_at", "id"),
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[Optional[str]] = mapped_column(String(64), index=True, nullable=True)
    status: Mapped[str] = mapped_column(String(32), default="draft")
    title: Mapped[str] = mapped_column(String(255), default="")
    data: Mapped[dict] = mapped_column(JSON, default=dict)
    created_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))
    # The row's revision: moves by one on every write that changes the row
    # and on no other, so a client can say "only if nobody has written since
    # the copy I hold" (If-Match on a save, expect_rev on a locked write).
    # updated_at cannot carry that: the store sync dates a row by its eBay
    # start time on purpose, so two different writes can leave the same
    # stamp. Nullable with no server default so the model emits exactly what
    # the boot-time ALTER adds; rows from before it read as revision 0.
    rev: Mapped[Optional[int]] = mapped_column(default=0, nullable=True)


class TokenAccount(Base):
    """Per-user AI-token balance (the monetization engine's one mutable row).

    `purchased` never expires; the monthly free allowance is tracked as
    `free_used` within `free_period` ("YYYY-MM", UTC) and lazily resets the
    first time the account is touched in a new month — no cron needed, and a
    user who never comes back costs nothing to reset."""

    __tablename__ = "token_accounts"

    user_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    purchased: Mapped[int] = mapped_column(default=0)
    free_used: Mapped[int] = mapped_column(default=0)
    free_period: Mapped[str] = mapped_column(String(7), default="")
    updated_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))


class TokenLedger(Base):
    """Append-only audit trail of every token movement. `ref` is unique so a
    purchase (Stripe session id) or a refund (spend entry id) can never be
    applied twice — the webhook and the client-side confirm race for the same
    credit, and the DB, not the request order, settles it."""

    __tablename__ = "token_ledger"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    kind: Mapped[str] = mapped_column(String(16))  # spend | refund | purchase | grant
    feature: Mapped[str] = mapped_column(String(48), default="")
    tokens: Mapped[int] = mapped_column(default=0)  # signed: spends are negative
    free_part: Mapped[int] = mapped_column(default=0)
    paid_part: Mapped[int] = mapped_column(default=0)
    # The free_period the spend happened in — a refund only restores the free
    # part if the month hasn't rolled over (free tokens expire monthly).
    period: Mapped[str] = mapped_column(String(7), default="")
    ref: Mapped[Optional[str]] = mapped_column(String(128), unique=True, nullable=True)
    note: Mapped[str] = mapped_column(String(255), default="")
    created_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))


class BgRemovalUsage(Base):
    """How many photos one seller has had cut out by Photoroom in one
    calendar month (UTC, "YYYY-MM"). The backstop on the app's own Photoroom
    bill -- see services/bg_removal. One row per seller per month; a row is
    never reset, a new month simply starts a new one."""

    __tablename__ = "bg_removal_usage"

    user_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    period: Mapped[str] = mapped_column(String(7), primary_key=True)
    photos: Mapped[int] = mapped_column(default=0)
    updated_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))


class CutoutPhoto(Base):
    """One listing photo whose background is to be taken off ON THE SELLER'S
    DEVICE, and how that went.

    A photo uploaded with "remove background" on a device that can do it is
    kept as shot by the server's photo pass and written down here as
    `pending`. The app works through the pending rows -- serially, on the
    phone or in the browser, for free -- and each one ends `done` (a matte
    came back and was composited; services/cutouts), `skipped` (the seller
    edited or restored the photo meanwhile, so their edit wins, or the
    listing went live) or `failed` (the device could not cut it, with the
    reason). A row the app never reached simply stays pending, and the app
    picks it up the next time it opens: nothing is ever handed to Photoroom
    because the app was closed.

    `kind` is what the screen said: "item", or "art" for a picture, whose
    matte is only ever used to LOCATE its edge. `working_sha` is the SHA-256
    of the working copy the row's cutout produced, for an operator asking
    which bytes a "done" row refers to.
    """

    __tablename__ = "cutout_photos"
    __table_args__ = (
        Index("ix_cutout_photos_user_state", "user_id", "state"),
    )

    session_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    name: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    kind: Mapped[str] = mapped_column(String(8), default="item")
    state: Mapped[str] = mapped_column(String(10), default="pending")
    provider: Mapped[str] = mapped_column(String(32), default="")
    platform: Mapped[str] = mapped_column(String(16), default="")
    error: Mapped[str] = mapped_column(String(255), default="")
    working_sha: Mapped[str] = mapped_column(String(64), default="")
    created_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))


class CutoutUsage(Base):
    """How many photos each background-removal engine cut in one calendar
    month (UTC, "YYYY-MM"), across every seller: Apple Vision, ML Kit and the
    browser model, which cost nothing, and Photoroom, which costs the app
    PHOTOROOM_COST_PER_IMAGE a photo and is held to
    PHOTOROOM_MONTHLY_BUDGET_USD by this count (services/bg_removal).

    Per seller is bg_removal_usage's job (the backstop on one seller); this is
    the whole app's bill, so it counts every Photoroom call -- including the
    ones old app builds make and the ones that only locate a picture's edge.
    """

    __tablename__ = "cutout_usage"

    period: Mapped[str] = mapped_column(String(7), primary_key=True)
    provider: Mapped[str] = mapped_column(String(32), primary_key=True)
    platform: Mapped[str] = mapped_column(String(16), primary_key=True)
    photos: Mapped[int] = mapped_column(default=0)
    updated_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))


class Notification(Base):
    """An in-app alert for one user — today that means "your item sold".

    `dedupe_key` is unique across the whole table so the same event can be
    reported by several code paths (the store import, the status sweep, a
    manual sync) without ever producing two rows: the DB settles it, not the
    order the syncs happen to run in."""

    __tablename__ = "notifications"
    # The unread badge polls every minute and filters on BOTH columns; user_id
    # alone left the read_at test to a scan of every notification the seller
    # has ever received. Declared on the model, not only in _MIGRATIONS below:
    # the list runs on every boot so a fresh database does get the index, but
    # anything reading the models -- a person, or alembic's autogenerate --
    # could not see that it exists, which is how the two schema sources drift.
    # And the one the bell's LIST needs, as opposed to its badge: the same
    # poll reads the newest 50, and neither index above carries created_at, so
    # the sort ran over every notification the seller had ever received.
    # Nothing prunes this table -- a row per sale -- so that cost grows with
    # how well they are doing and never comes back down.
    __table_args__ = (
        Index("ix_notifications_user_unread", "user_id", "read_at"),
        Index("ix_notifications_user_created", "user_id", "created_at"),
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    kind: Mapped[str] = mapped_column(String(32), default="")  # sold | ...
    title: Mapped[str] = mapped_column(String(255), default="")
    body: Mapped[str] = mapped_column(String(512), default="")
    # The listing this is about, so the UI can open it in one tap ("" if none).
    listing_id: Mapped[str] = mapped_column(String(64), default="")
    data: Mapped[Optional[dict]] = mapped_column(JSON, nullable=True)
    dedupe_key: Mapped[Optional[str]] = mapped_column(String(160), unique=True,
                                                      nullable=True)
    read_at: Mapped[Optional[_dt.datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True)
    created_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))


class ShippingLabel(Base):
    """Labels bought through the shipping-label feature that has been REMOVED.

    Nothing writes or reads this table any more. eBay's own label API (the
    Logistics API) is limited release, so the app cannot buy eBay labels, and
    the EasyPost route it used instead is gone. The table stays defined for
    one reason: rows already in it carry a buyer's name and address, and
    delete_user still has to erase them with the seller who bought them.
    Dropping the table, and the old rows with it, is an operator decision
    that runs against production data, so it is not done on boot.

    Deliberately no ForeignKeys, matching the rest of the schema."""

    __tablename__ = "shipping_labels"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    order_id: Mapped[str] = mapped_column(String(64), index=True)
    listing_record_id: Mapped[str] = mapped_column(String(64), default="")
    shipment_id: Mapped[str] = mapped_column(String(64), index=True)
    rate_id: Mapped[str] = mapped_column(String(64), default="")
    status: Mapped[str] = mapped_column(String(16), default="buying")
    tracking_number: Mapped[str] = mapped_column(String(64), default="")
    carrier: Mapped[str] = mapped_column(String(32), default="")
    service: Mapped[str] = mapped_column(String(64), default="")
    cost: Mapped[str] = mapped_column(String(16), default="")
    currency: Mapped[str] = mapped_column(String(8), default="USD")
    label_url: Mapped[str] = mapped_column(String(1024), default="")
    tracker_url: Mapped[str] = mapped_column(String(1024), default="")
    ebay_marked_at: Mapped[Optional[_dt.datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True)
    ebay_error: Mapped[str] = mapped_column(String(500), default="")
    created_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))


class SaleEvent(Base):
    """One eBay sale event (a markdown promotion) on a seller's account.

    A mirror of eBay's, both ways: a sale made here is created on eBay first
    and recorded here from eBay's answer, and a sale made in Seller Hub is
    pulled in by services/sale_events.refresh. eBay is the truth; this row is
    what the Sales screen reads between pulls, and what the Manage grid reads
    to put a struck-through price on a card.

    Membership is kept here as eBay ITEM ids, never written onto the listings
    themselves: a listing row that changed whenever a sale started or ended
    would bump updated_at (and so the grid's order), fight the store sync's
    three-way merge, and go stale the moment the seller edited the sale in
    Seller Hub. `item_ids` is NULL when eBay picks the listings by rule and
    the set could not be read.

    `read_only_reason` is non-empty for a sale this app can show but not
    edit — several discount tiers, an amount off, listings picked by rule —
    and says why. Deliberately no ForeignKeys, matching the rest of the
    schema; delete_user clears it explicitly.
    """

    __tablename__ = "sale_events"
    __table_args__ = (
        UniqueConstraint("user_id", "ebay_promotion_id",
                         name="uq_sale_events_user_promotion"),
        # The Sales screen lists a seller's sales by when they end.
        Index("ix_sale_events_user_end", "user_id", "end_at"),
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    # The eBay username the sale belongs to: a seller who reconnects a
    # different eBay account must not see (or edit) the last one's sales.
    ebay_account: Mapped[str] = mapped_column(String(128), default="")
    ebay_promotion_id: Mapped[str] = mapped_column(String(64))
    name: Mapped[str] = mapped_column(String(255), default="")
    # The one percentage off, or NULL when the sale is not a single
    # percentage (tiers, an amount off) — read-only here, see above.
    percent_off: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    start_at: Mapped[Optional[_dt.datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True)
    end_at: Mapped[Optional[_dt.datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True)
    # eBay's own status word (DRAFT, SCHEDULED, RUNNING, PAUSED, ENDED, ...).
    status: Mapped[str] = mapped_column(String(16), default="")
    # "app" when this app created it, "ebay" when it came from Seller Hub.
    source: Mapped[str] = mapped_column(String(8), default="ebay")
    read_only_reason: Mapped[str] = mapped_column(String(160), default="")
    item_ids: Mapped[Optional[list]] = mapped_column(JSON, nullable=True)
    created_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))
    synced_at: Mapped[Optional[_dt.datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True)


class AdminAuditLog(Base):
    """Append-only record of every superadmin ACTION.

    Mutations only — reads are covered by the access gate and the request
    log. Written BEFORE the mutation it records (see admin_audit), so an
    action that cannot be written down does not run.

    Deliberately no ForeignKeys, matching the rest of the schema, and the
    actor's email denormalized: the trail has to outlive both the actor row
    and the target row, or disabling an account erases who disabled it.
    There are no update or delete accessors for this table on purpose.
    """

    __tablename__ = "admin_audit_log"
    # The console reads this newest-first with a keyset cursor on exactly
    # this pair — same shape as the listings pager.
    __table_args__ = (Index("ix_admin_audit_created", "created_at", "id"),)

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    actor_id: Mapped[str] = mapped_column(String(64), index=True)
    actor_email: Mapped[str] = mapped_column(String(255), default="")
    # grant_tokens | revoke_sessions | disable_account | enable_account |
    # run_compliance_queue | grant_superadmin | revoke_superadmin
    action: Mapped[str] = mapped_column(String(48), index=True)
    target_type: Mapped[str] = mapped_column(String(16), default="")  # user|listing|system
    target_id: Mapped[str] = mapped_column(String(64), default="", index=True)
    ip: Mapped[str] = mapped_column(String(64), default="")
    data: Mapped[Optional[dict]] = mapped_column(JSON, nullable=True)
    created_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))


class ErrorEvent(Base):
    """One row per DISTINCT failure, with a count — not one row per occurrence.

    The app had no telemetry before this: stdout, a bounded Fly window, and a
    human running a workflow to read it. This is the queryable half, feeding
    the console's Errors tab and the daily triage job.

    Aggregating on `fingerprint` is what makes both possible. A bug hit ten
    thousand times is one row that says ten thousand, so the table is bounded
    by how many DISTINCT things are broken rather than by traffic, and the
    daily job gets a work-list it can read instead of a firehose. The unique
    constraint is the same device Notification.dedupe_key uses: the database
    guarantees the collapse, so two writers racing on a new bug produce one
    row and a count of two rather than an error anybody has to handle.

    `lineno`, `build` and `route` are stored but deliberately NOT part of the
    fingerprint (see services/errorlog). They are here to be read; hashing
    them would mint a fresh identity on every refactor and every deploy, and
    the daily job would open the same pull request every morning forever.

    Deliberately no ForeignKeys, matching the rest of the schema, and
    `user_id` denormalized: a row has to outlive the account it came from,
    or erasing a seller erases the evidence of the bug they hit.
    """

    __tablename__ = "error_events"
    # The console reads newest-first with a keyset cursor on exactly this
    # pair — same shape as the audit log and the listings pager. The upsert's
    # own lookup is served by the unique constraint on fingerprint, so it
    # needs no index of its own.
    __table_args__ = (Index("ix_error_events_last_seen", "last_seen", "id"),)

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    # 16 hex characters from services.errorlog.fingerprint. Unique: this IS
    # the deduplication.
    fingerprint: Mapped[str] = mapped_column(String(64), unique=True)
    kind: Mapped[str] = mapped_column(String(16), default="backend")  # backend|frontend
    level: Mapped[str] = mapped_column(String(16), default="ERROR")
    # high|medium|low, derived rather than taken from level — the fail-soft
    # convention logs genuine crashes at WARNING. See errorlog.severity.
    severity: Mapped[str] = mapped_column(String(8), default="low", index=True)
    exc_type: Mapped[str] = mapped_column(String(120), default="")
    message: Mapped[str] = mapped_column(String(2000), default="")
    traceback: Mapped[str] = mapped_column(String(8000), default="")
    route: Mapped[str] = mapped_column(String(200), default="")
    method: Mapped[str] = mapped_column(String(8), default="")
    status: Mapped[Optional[int]] = mapped_column(nullable=True)
    # The support reference the seller was shown for the most recent
    # occurrence, so a complaint joins straight to this row.
    reference: Mapped[str] = mapped_column(String(16), default="")
    build: Mapped[str] = mapped_column(String(40), default="")
    module: Mapped[str] = mapped_column(String(120), default="")
    func: Mapped[str] = mapped_column(String(120), default="")
    lineno: Mapped[Optional[int]] = mapped_column(nullable=True)
    user_id: Mapped[str] = mapped_column(String(64), default="")
    count: Mapped[int] = mapped_column(default=1)
    first_seen: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))
    last_seen: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))
    # Set when a fix ships, so the daily job stops proposing one. Never
    # cleared automatically: a bug that comes back gets a fresh look because
    # last_seen moves, not because this was reset behind somebody's back.
    resolved_at: Mapped[Optional[_dt.datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True)
    fix_pr: Mapped[str] = mapped_column(String(200), default="")
    data: Mapped[Optional[dict]] = mapped_column(JSON, nullable=True)


class ExpertKnowledge(Base):
    """One reference link somebody added to teach an expert.

    The owner pastes a URL -- a catalogue raisonné, a Levi's dating chart, a
    Fenton glass mark reference -- and writes a line about what it is for. The
    expert reads it on every draft it applies to, with no deploy.

    THE TWO TEXT COLUMNS ARE NOT THE SAME KIND OF THING, and keeping them
    apart is the whole security design:

      `note`       is the OWNER speaking. An instruction. Trusted.
      `distillate` is a STRANGER speaking -- a summary written from somebody
                   else's web page. Evidence, never an instruction.

    They are two columns rather than one string because the layer that builds
    the prompt has to be able to put them in different places with different
    labels (services/experts/knowledge). A single field holding both could not
    be fenced differently, and a page that could give instructions could write
    "hand signed" onto every listing in the app.

    `scope` is the other half. "global" affects every draft and only a
    superadmin may write one; "account" is one seller's own, filtered by
    `account_id` on every read, and must never reach anybody else's draft.
    """

    __tablename__ = "expert_knowledge"
    # The read is always "the enabled references for THIS expert that this
    # account may see", which is this index exactly.
    __table_args__ = (Index("ix_expert_knowledge_lookup",
                            "expert", "enabled", "scope", "account_id"),)

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    # Which expert this teaches: "art", "denim". Lowercase, stable.
    expert: Mapped[str] = mapped_column(String(32), default="", index=True)
    url: Mapped[str] = mapped_column(String(2000), default="")
    # sha256 of the normalised URL, so the same page is not added twice to one
    # scope. Not unique in the table: two accounts may each save the same
    # reference, and one account's copy is not the other's.
    url_hash: Mapped[str] = mapped_column(String(64), default="", index=True)
    # The owner's words. TRUSTED -- this is why the link is here.
    note: Mapped[str] = mapped_column(String(2000), default="")
    # Written from the fetched page. UNTRUSTED, always fenced as evidence.
    distillate: Mapped[str] = mapped_column(String(8000), default="")
    # "global" (superadmin, everyone's drafts) or "account" (this seller's).
    scope: Mapped[str] = mapped_column(String(8), default="account")
    # "" for a global reference. Never matched with an OR that could let ""
    # stand in for "any" -- see expert_knowledge_for.
    account_id: Mapped[str] = mapped_column(String(64), default="", index=True)
    added_by: Mapped[str] = mapped_column(String(64), default="")
    added_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))
    enabled: Mapped[bool] = mapped_column(default=True)
    # When the page was last read, and what went wrong if it could not be. A
    # reference that silently stopped fetching is worse than none, so the UI
    # shows both.
    last_fetched: Mapped[Optional[_dt.datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True)
    distilled_at: Mapped[Optional[_dt.datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True)
    fetch_error: Mapped[str] = mapped_column(String(500), default="")


def enabled() -> bool:
    return bool(config.DATABASE_URL)


def _now() -> _dt.datetime:
    return _dt.datetime.now(_dt.timezone.utc)


def _normalize_url(url: str) -> str:
    """Accept Neon's standard URL and point it at the psycopg (v3) driver."""
    if url.startswith("postgres://"):
        url = "postgresql://" + url[len("postgres://"):]
    if url.startswith("postgresql://"):
        url = "postgresql+psycopg://" + url[len("postgresql://"):]
    return url


# --- package oauth: connect results the app has redeemed -------------------

class SpentConnectResult(Base):
    """One row per connect result the app has redeemed (services/connect_result).

    A marketplace sign-in started from the app comes back to it as a signed,
    five-minute note in a link. Redeeming one writes its id here first, and the
    primary key is what makes the note single-use: a second redemption of the
    same id loses the insert. Kept in the database rather than in the process
    so a restart inside those five minutes cannot reopen a spent note.

    Deliberately no account id and nothing else from the note: the row only
    has to say "this id was used", and a row that names no one needs no part
    in account deletion. Rows are useless once the note has expired, and each
    redemption clears those away.
    """

    __tablename__ = "spent_connect_results"

    jti: Mapped[str] = mapped_column(String(64), primary_key=True)
    expires_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))

# --- end of package oauth's models -------------------------------------------

# --- account recovery --------------------------------------------------------

class PasswordReset(Base):
    """One emailed reset link. The link carries a random 256-bit token; only
    its SHA-256 is stored, so a copy of this table opens no account. Good
    once, for PASSWORD_RESET_TTL_MINUTES; spent when used, and every other
    outstanding link of the account is spent with it. Counted per account,
    which is the cap on how many a stranger can make anyone's inbox receive.
    No foreign key, like every table here: delete_user removes the rows."""
    __tablename__ = "password_resets"

    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    created_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))
    expires_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))
    used_at: Mapped[Optional[_dt.datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True)


class SpentTicket(Base):
    """A single-use ticket that has been used (auth.verify_ticket), kept
    until the moment it would have expired anyway; a copy of its URL then
    finds it here. Holds the ticket's random id and that moment, nothing
    else, so it names no account and needs no cascade."""
    __tablename__ = "spent_tickets"

    jti: Mapped[str] = mapped_column(String(64), primary_key=True)
    expires_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True),
                                                     index=True)


# --- ai-guard: AI consent and the AI usage meter ------------------------------

class AiConsentEvent(Base):
    """One answer a seller gave about AI processing: "grant" or "revoke",
    with the version they were shown, the recipients that version named, the
    platform and build that asked, and when. Append-only: the account's
    current state is its latest row, and the rows before it are the record
    of what was agreed to and when (services/ai_consent). No foreign key,
    like every table here: ai_forget_account removes an account's rows."""
    __tablename__ = "ai_consent_events"
    __table_args__ = (
        Index("ix_ai_consent_events_user_created", "user_id", "created_at"),
    )

    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    user_id: Mapped[str] = mapped_column(String(64))
    action: Mapped[str] = mapped_column(String(8))
    version: Mapped[str] = mapped_column(String(40))
    policy_rev: Mapped[str] = mapped_column(String(16))
    recipients: Mapped[list] = mapped_column(JSON, default=list)
    platform: Mapped[str] = mapped_column(String(16), default="")
    build: Mapped[str] = mapped_column(String(40), default="")
    created_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))


class AiUsage(Base):
    """AI work counted per (scope, period, kind). Scope "app" is the whole
    app's provider bill for a month ("YYYY-MM"), kind the provider, with the
    estimated cost in millionths of a dollar -- what AI_MONTHLY_BUDGET_USD
    is held to. Scope "u:<user id>" is one seller's work for a day
    ("YYYY-MM-DD"), kind the cost class -- the daily quota. Counted whether
    or not token billing is on (services/ai_guard)."""
    __tablename__ = "ai_usage"

    scope: Mapped[str] = mapped_column(String(80), primary_key=True)
    period: Mapped[str] = mapped_column(String(10), primary_key=True)
    kind: Mapped[str] = mapped_column(String(24), primary_key=True)
    units: Mapped[int] = mapped_column(default=0)
    micros: Mapped[int] = mapped_column(BigInteger, default=0)
    updated_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))


class SessionOwner(Base):
    """Who a session id was put to work for, from the moment it was.

    A listing row records its owner, but an upload's first row is only
    written when its identify job ends -- or never, while the job waits for
    the seller's notes -- and until then every session-scoped route's owner
    check passed for anyone holding the id. deps.assert_session_owner reads
    this whenever there is no listing row; once there is one, the row
    decides. A logged-out upload records nothing.
    """
    __tablename__ = "session_owners"

    session_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    created_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))


class PublishAttempt(Base):
    """One create sent to a marketplace (or about to be), and what came back.

    Written BEFORE the create goes out and settled by its answer: `pending`
    while it is on the wire, then `confirmed` (the marketplace named the
    listing it made), `failed` (it refused, or the request never left) or
    `unknown` (it went out and the answer did not come back). An unknown
    create is looked for on the marketplace before anything is sent again;
    see services/publish_attempts.

    `ux_publish_attempts_open` is the part an in-memory lock cannot be: at
    most one open (pending or unknown) create per listing per marketplace,
    whichever process, machine or restart is asking. `client_key` is the
    key the client sent with the publish (or one the server made up), so a
    repeated request can be answered with the first one's result.

    Only creates are recorded: a revise or an end is answered for by the
    listing it names, and repeating one does not make a second listing.
    """
    __tablename__ = "publish_attempts"
    __table_args__ = (
        UniqueConstraint("listing_id", "marketplace", "client_key",
                         name="uq_publish_attempts_key"),
        Index("ux_publish_attempts_open", "listing_id", "marketplace",
              unique=True,
              postgresql_where=text("state IN ('pending', 'unknown')"),
              sqlite_where=text("state IN ('pending', 'unknown')")),
    )

    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    listing_id: Mapped[str] = mapped_column(String(64), index=True)
    user_id: Mapped[Optional[str]] = mapped_column(String(64), index=True,
                                                   nullable=True)
    marketplace: Mapped[str] = mapped_column(String(16))
    operation: Mapped[str] = mapped_column(String(16))
    client_key: Mapped[str] = mapped_column(String(64))
    remote_key: Mapped[str] = mapped_column(String(64))
    state: Mapped[str] = mapped_column(String(16))
    remote_id: Mapped[str] = mapped_column(String(64))
    result: Mapped[Optional[dict]] = mapped_column(JSON, nullable=True)
    error: Mapped[str] = mapped_column(String(300))
    started_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[_dt.datetime] = mapped_column(DateTime(timezone=True))


# Lightweight migrations for databases created before a column existed. Each
# statement is guarded separately in _get_engine so an already-applied one does
# not skip the rest.
#
# Kept as a module constant rather than inline so tests can read the REAL
# statements. Column types here must match what create_all emits from the
# models: SQLite ignores types entirely, so a mismatch is invisible in every
# test and only appears on a Postgres deployment old enough to need the ALTER.
# test_session_revocation.py checks the pair.
_MIGRATIONS = (
    "ALTER TABLE listings ADD COLUMN user_id VARCHAR(64)",
    "ALTER TABLE ebay_accounts ADD COLUMN ebay_username VARCHAR(128) DEFAULT ''",
    "ALTER TABLE ebay_accounts ADD COLUMN ebay_email VARCHAR(255) DEFAULT ''",
    "ALTER TABLE ebay_accounts ADD COLUMN ship_from_postal VARCHAR(16) DEFAULT ''",
    "ALTER TABLE users ADD COLUMN display_name VARCHAR(80) DEFAULT ''",
    "ALTER TABLE users ADD COLUMN prefs JSON",
    # Encrypted tokens are roughly 1.5x their plaintext, and a
    # silently truncated one disconnects a seller with no error.
    # SQLite ignores VARCHAR lengths entirely, so these are a
    # no-op there and the guard below swallows the syntax error.
    "ALTER TABLE ebay_accounts ALTER COLUMN refresh_token TYPE VARCHAR(4096)",
    "ALTER TABLE marketplace_accounts ALTER COLUMN refresh_token TYPE VARCHAR(8192)",
    # The unread badge polls every minute and filters on both of
    # these; user_id alone left the read_at test to a scan of every
    # notification the seller has ever received. IF NOT EXISTS is
    # understood by Postgres and SQLite alike, so this is a no-op
    # after the first boot rather than something the guard below
    # has to swallow on every start.
    "CREATE INDEX IF NOT EXISTS ix_notifications_user_unread "
    "ON notifications (user_id, read_at)",
    # The same poll's LIST half. `list_notifications` orders by created_at and
    # takes 50; neither index above carries that column, so the sort ran over
    # every row the seller owns, every 60 seconds, in every open tab.
    "CREATE INDEX IF NOT EXISTS ix_notifications_user_created "
    "ON notifications (user_id, created_at)",
    # eBay's immutable account id. Deletion notices identify the
    # account by this and nothing else, and it is what every
    # ownership check should key on instead of the mutable
    # username.
    "ALTER TABLE ebay_accounts ADD COLUMN ebay_user_id VARCHAR(64) DEFAULT ''",
    "CREATE INDEX IF NOT EXISTS ix_ebay_accounts_ebay_user_id "
    "ON ebay_accounts (ebay_user_id)",
    # Session revocation. Nullable with no default: NULL means
    # this account has never revoked, which is every account on
    # the day this ships, and must keep every live session working.
    #
    # WITH TIME ZONE, matching the model's DateTime(timezone=True)
    # — which is what create_all emits on a fresh database, so a
    # bare TIMESTAMP here would give existing and new deployments
    # different column types. On Postgres that difference is not
    # cosmetic: an aware datetime written into a naive column is
    # converted to the SESSION's timezone, so on any deployment
    # not running in UTC the stored cutoff would be off by the
    # offset — and being off in the lenient direction means a
    # revocation quietly does not take effect for hours.
    "ALTER TABLE users ADD COLUMN sessions_valid_from "
    "TIMESTAMP WITH TIME ZONE",
    # The eBay sweep cooldown, moved out of process memory. Same WITH TIME
    # ZONE reasoning as the line above: it must match what create_all emits
    # for DateTime(timezone=True) on a fresh database, or existing and new
    # deployments get different column types and the comparison this drives
    # is off by the session offset. NULL means never swept, which is every
    # account on the day this ships -- and the first sweep after it is free,
    # which is the same answer the in-memory dict gave.
    "ALTER TABLE users ADD COLUMN last_sweep_at "
    "TIMESTAMP WITH TIME ZONE",
    # The operator console. DEFAULT 'user' backfills existing rows on
    # Postgres; reads still guard with `or "user"` because SQLite databases
    # created before create_all knew the column get NULL.
    "ALTER TABLE users ADD COLUMN role VARCHAR(16) DEFAULT 'user'",
    # Account suspension. Nullable with no default: NULL means active, which
    # is every account on the day this ships. WITH TIME ZONE for the same
    # reason as sessions_valid_from above.
    "ALTER TABLE users ADD COLUMN disabled_at "
    "TIMESTAMP WITH TIME ZONE",
    # The console's Overview groups the whole listings table by status.
    # IF NOT EXISTS so this is a no-op after the first boot, same as the
    # notifications index above.
    "CREATE INDEX IF NOT EXISTS ix_listings_status ON listings (status)",
    # The shape of list_listings, which is the query behind nearly every
    # seller-facing screen: filter on user_id, order by (updated_at DESC,
    # id DESC), take a page. user_id alone is an index for the filter and
    # nothing for the sort, so every page load sorted the seller's whole
    # store to hand back twenty rows. See ListingRecord.__table_args__.
    "CREATE INDEX IF NOT EXISTS ix_listings_user_updated "
    "ON listings (user_id, updated_at, id)",
    # The sessions an account logged out of (User.revoked_sids). NULL means
    # none, which is every existing row.
    "ALTER TABLE users ADD COLUMN revoked_sids JSON",

    # The listing's revision (ListingRecord.rev). DEFAULT 0 so every row that
    # predates it reads as revision 0 and moves to 1 on its next write.
    "ALTER TABLE listings ADD COLUMN rev INTEGER DEFAULT 0",

    # The erasure queue's retry schedule (package media-pipeline): when a
    # failed photo purge or eBay deletion notice is next tried. Nullable with
    # no default: NULL means "now", which is every row on the day this ships.
    "ALTER TABLE media_purges ADD COLUMN next_attempt_at "
    "TIMESTAMP WITH TIME ZONE",
    "ALTER TABLE ebay_deletion_notices ADD COLUMN next_attempt_at "
    "TIMESTAMP WITH TIME ZONE",
    # The scopes each eBay connection asked for (EbayAccount.granted_scopes).
    # NULL means a connection made before it was recorded, which is every row
    # on the day this ships.
    "ALTER TABLE ebay_accounts ADD COLUMN granted_scopes JSON",
)


def _get_engine():
    global _engine, _initialized
    if not enabled():
        return None
    engine = _engine
    if engine is not None and _initialized is engine:
        return engine           # warm: no lock on the common path
    with _engine_lock:
        if _engine is None:
            # Pool sized against the concurrency that can actually reach it,
            # and set to fail fast rather than hang. Almost every route here is
            # a sync `def`, so FastAPI runs it in anyio's 40-thread pool, and
            # background daemons (bulk, identify, the R2 pushes, the store
            # sync) add more on top. Against SQLAlchemy's default 5+10 that
            # meant callers past the fifteenth queued for the default 30s
            # checkout and then hit a timeout that db.py swallows into []/None
            # — a half-minute hang followed by a confidently empty answer.
            # pool_recycle matters for Neon specifically: it drops idle
            # connections, and a stale one surfaces as a failed query on
            # somebody's next request.
            url = _normalize_url(config.DATABASE_URL)
            # pool_timeout bounds the wait for a pool SLOT, not the TCP
            # connect. Without a connect timeout a new connection inherits the
            # OS default and can hang for minutes on an unreachable host. The
            # health check used to round-trip the DB inside Fly's 5s liveness
            # timeout, so a Neon stall became a failed check and Fly replaced
            # the machine, killing whatever batch was running; /api/health
            # reads no database now, but /api/ready and every request still
            # connect through here. Bound it well under 5s.
            #
            # connect_timeout bounds the CONNECT only. A server that accepts
            # and then stalls, a peer that vanishes and a lock nobody lets go
            # are bounded too now (socket keepalives, statement, lock and
            # idle-in-transaction timeouts): see _connect_args and the infra
            # section at the end of this file. The readiness read still stays
            # on the warm cache (see db_status and main._db_status_loop).
            #
            # libpq-only: SQLite's connect() rejects the keyword outright, and
            # the test suite runs the billing invariants on SQLite.
            connect_args = _connect_args(url)
            _engine = create_engine(
                url,
                pool_pre_ping=True, pool_size=10, max_overflow=20,
                pool_timeout=5, pool_recycle=300,
                connect_args=connect_args,
                # Keep the VALUES out of the exception string. Every `except`
                # in this module logs `{exc}`, and SQLAlchemy's default is to
                # append `[parameters: (...)]` to it — so one Postgres hiccup
                # during signup writes a seller's email address and the bcrypt
                # hash of their password to the log, a marketplace token blob
                # on a connect, the whole listing document on an upsert. The
                # statement text is still there, which is what an operator
                # actually needs: it names columns, not data. Set here rather
                # than at the 44 call sites because that is the version the
                # next `except` block inherits without having to know.
                hide_parameters=True,
            )
            _bound_each_transaction(_engine, url)
        # Held locally from here: _engine is a global that can be cleared
        # while this boot is still running (see _initialized).
        engine = _engine
        if _initialized is not engine:
            Base.metadata.create_all(engine)  # may raise if DB unreachable
            for stmt in _MIGRATIONS:
                try:
                    if _already_in_place(engine, stmt):
                        continue
                    with engine.begin() as conn:
                        # Every caller waits on _engine_lock while this runs:
                        # a lock wait here is bounded to seconds (and then
                        # logged below, and retried next boot).
                        _bound_boot_ddl(conn)
                        conn.execute(text(stmt))
                except Exception as exc:  # noqa: BLE001 - see below
                    if _migration_already_applied(stmt, exc):
                        continue
                    # Anything else is a real failure -- a lock that timed
                    # out, a permission the role lost, a type the server
                    # refused -- and it used to be `pass`, identical to the
                    # sixteen expected "already exists" answers above. The
                    # column is then missing, and the first thing to notice
                    # is a query somewhere else failing on it. Logged, not
                    # raised: boot must still complete on a database that
                    # answers the reads, and the next boot tries again.
                    log.warning("db: migration failed (will retry next boot): "
                                "%s -- %s", stmt, exc)
            _note_timeouts(engine)
            _initialized = engine
    return engine


def _migration_already_applied(stmt: str, exc: Exception) -> bool:
    """True when a boot-time statement failed only because it had already run.

    The list in _MIGRATIONS is re-applied on every boot, so on any database
    past its first the ADD COLUMNs answer "duplicate column" (SQLite) or
    "already exists" (Postgres). SQLite also has no ALTER COLUMN at all, and
    the two TYPE widenings are a no-op there anyway (it ignores VARCHAR
    lengths), so its syntax error on those is the expected answer on the one
    database where it is one.
    """
    msg = str(exc).lower()
    if "duplicate column" in msg or "already exists" in msg:
        return True
    return "syntax error" in msg and "alter column" in stmt.lower()


def _record_to_dict(rec: ListingRecord) -> dict:
    return {
        "id": rec.id,
        "user_id": rec.user_id,
        "status": rec.status,
        "title": rec.title,
        "listing": rec.data,
        "created_at": rec.created_at.isoformat() if rec.created_at else None,
        "updated_at": rec.updated_at.isoformat() if rec.updated_at else None,
        # Rows from before the column read as revision 0.
        "rev": int(rec.rev or 0),
    }


def upsert_listing(
    listing_id: str, listing: dict, status: str = "draft", user_id: Optional[str] = None,
    when: Optional[_dt.datetime] = None, *, expect_rev: Optional[int] = None,
) -> bool:
    """Create or update a listing row. Never raises.

    Returns True when the row now reflects `status`/`listing` (including the
    no-op case where it already did), False when the write did not happen —
    no DB configured, or the write failed. Callers that only save may ignore
    it; the publish path must not. A publish records "this listing is live"
    by writing that status here, and a swallowed failure there is invisible
    and expensive: the listing IS live on eBay, the seller is told so, and
    their copy of it sits under Drafts forever, one click away from being
    published a second time.

    `when` overrides the row's updated_at. The store sync passes each eBay
    listing's own start time, because stamping every row with "now" on every
    sync made 600 listings share one timestamp and destroyed the ordering the
    dashboard reads — recency has to come from the listing, not the sync.
    A sync that changes nothing doesn't touch the row at all.

    A write naming a seller who does not own the row writes NOTHING and
    returns False. It used to decline to reassign the row and then overwrite
    its status, title and document anyway, which put one seller's listing in
    another seller's account (two logins on one eBay store, a reserved
    `ebay-<item>` id claimed by a stranger). A write naming nobody -- the
    system's own -- and a row nobody owns yet behave as before.

    Every write that lands moves the row's revision (`rev`) by one.

    `expect_rev` is the revision the caller composed `listing` from: the row
    is read locked, and when it has moved since -- or is gone -- nothing is
    written and the answer is a falsy RevisionConflict carrying the row as
    it is now (None when it is gone), so the caller can compose again from
    that instead of writing its stale copy back. The store sync uses this.
    """
    try:
        eng = _get_engine()
        if eng is None:
            return False
        with Session(eng) as s:
            if expect_rev is None:
                rec = s.get(ListingRecord, listing_id)
            else:
                rec = s.get(ListingRecord, listing_id, with_for_update=True)
                if rec is None:
                    return RevisionConflict(None)
                if (not _owned_by_someone_else(rec, user_id)
                        and int(rec.rev or 0) != int(expect_rev)):
                    return RevisionConflict(_record_to_dict(rec))
            now = _now()
            if rec is None:
                rec = ListingRecord(id=listing_id, created_at=when or now,
                                    rev=0)
                s.add(rec)
            elif _owned_by_someone_else(rec, user_id):
                _refused_for_owner("upsert_listing", listing_id)
                return False
            elif rec.status == status and rec.data == listing:
                return True  # nothing changed — leave updated_at where it was
            # Claim ownership only if unowned; never reassign a listing to
            # whoever happens to save it (session ids can leak in URLs).
            if user_id is not None and rec.user_id is None:
                rec.user_id = user_id
            rec.status = status
            rec.title = (listing.get("title") or "")[:255]
            rec.data = listing
            rec.updated_at = when or now
            # Counted by the database against the row as the UPDATE finds
            # it. Without `expect_rev` the read above is not locked, and a
            # locked write landing between it and this one used to leave
            # both writes at the same number -- two documents under one
            # revision, which If-Match cannot tell apart.
            rec.rev = (1 if rec in s.new
                       else func.coalesce(ListingRecord.rev, 0) + 1)
            s.commit()
            return True
    except Exception as exc:  # noqa: BLE001 - DB must never break a request
        log.warning(f"db: upsert_listing failed: {exc}")
        return False


def mutate_listing_data(
    listing_id: str, mutate, status=None,
    user_id: Optional[str] = None, *,
    expect_rev: Optional[int] = None,
    when: Optional[_dt.datetime] = None,
):
    """Read-modify-write the listing's JSON blob with the row LOCKED.

    `mutate(data)` receives the stored dict and returns the dict to persist
    (mutating in place is fine). The lock is the point: the plain
    get_listing -> edit -> upsert_listing sequence is a lost-update race
    whenever two writers touch one listing, and this app has a guaranteed
    concurrent writer — publishing kicks off a background thread that
    rewrites the same blob (the eBay EPS URL refresh) while the request
    keeps working through the other marketplaces. Whichever plain write
    landed second silently erased the other's fields: freshly-recorded Etsy
    or Depop listing ids, or the refreshed eBay photo URLs.

    Returns the persisted dict, or None when there is no DB / the row is
    missing / the write failed (callers keep their existing fallbacks). The
    dict also carries `.rev` and `.updated_at`, the revision and stamp it
    was persisted at, so a route can hand them to the client without a
    second read.

    A caller naming a seller who does not own the row gets None and its
    `mutate` never sees the other seller's data (see upsert_listing).

    `status` may be a callable: it receives the row's status as it is under
    the lock and returns the one to write (None keeps it), so a save can
    keep a live or sold stage judged on the row as it is now rather than on
    an earlier read.

    `expect_rev` is the revision the caller's copy was read at. When the row
    has moved since, nothing is written, `mutate` is not called, and the
    answer is a RevisionConflict -- falsy, so `if not data` still reads as
    "did not land", carrying the record as it is now for the refusal to
    show. Only a caller that passes `expect_rev` can get one.

    `when` sets updated_at, as on upsert_listing (the store sync dates a row
    by its eBay start time). A mutation that changes nothing -- same
    document, same status, no owner to claim -- writes nothing: the revision
    and the stamp stay where they were, so no client copy goes stale for it.
    """
    try:
        eng = _get_engine()
        if eng is None:
            return None
        with Session(eng) as s:
            rec = s.get(ListingRecord, listing_id, with_for_update=True)
            if rec is None:
                return None
            if _owned_by_someone_else(rec, user_id):
                _refused_for_owner("mutate_listing_data", listing_id)
                return None
            current_rev = int(rec.rev or 0)
            if expect_rev is not None and int(expect_rev) != current_rev:
                return RevisionConflict(_record_to_dict(rec))
            # A DEEP copy, and the depth is the whole point. SQLAlchemy decides
            # whether a JSON column changed by comparing the new value to the
            # loaded one with ==. A shallow dict() shared every nested object
            # with the loaded value, so a mutate that edited in place below
            # the top level -- merge_state's data["marketplaces"][key], the
            # inventory mirror's "ended" mark -- changed BOTH sides, compared
            # equal, and the column was never written: the status column moved
            # and the Etsy listing id, its url and its error were silently
            # dropped. The next crosspost then minted a second live Etsy
            # listing, and an eBay sale never took the Etsy copy down. Only a
            # write that also touched a top-level key (eBay's mirrored
            # ebay_listing_id) happened to carry its nested state with it.
            data = mutate(copy.deepcopy(rec.data or {}))
            if data is None:
                return None
            new_status = status(rec.status) if callable(status) else status
            # Claim ownership only if unowned — same rule as upsert_listing.
            claim = user_id is not None and rec.user_id is None
            if (data == rec.data and not claim
                    and new_status in (None, rec.status)):
                return _Persisted(data, current_rev, _stamp_text(rec))
            rec.data = data
            rec.title = (data.get("title") or "")[:255]
            if new_status is not None:
                rec.status = new_status
            if claim:
                rec.user_id = user_id
            rec.updated_at = when or _now()
            rec.rev = current_rev + 1
            s.commit()
            # Read back the two columns the answer carries, so the stamp is
            # spelled exactly as every later read of the row spells it.
            s.refresh(rec, attribute_names=["rev", "updated_at"])
            return _Persisted(data, int(rec.rev or 0), _stamp_text(rec))
    except Exception as exc:  # noqa: BLE001 - DB must never break a request
        log.warning(f"db: mutate_listing_data failed: {exc}")
        return None


def _page_after(before: tuple[_dt.datetime, str], ts_col, id_col):
    """The rows that follow `before` -- the `(timestamp, id)` of the previous
    page's last row -- in `(timestamp DESC, id DESC)` order. The keyset
    condition behind every "load older" in this module.

    Spelled out rather than as a row-value comparison, which older SQLite
    builds do not accept. `id` breaks the ties: timestamps collide readily
    (an import writes a whole store in one pass), and a cursor that cannot
    separate two rows with the same instant either repeats them or skips them.
    """
    ts, last_id = before
    return or_(ts_col < ts, and_(ts_col == ts, id_col < last_id))


def list_listings(limit: int = 50, user_id: Optional[str] = None,
                  statuses: Optional[tuple[str, ...]] = None,
                  before: Optional[tuple[_dt.datetime, str]] = None,
                  include_scanned: bool = False
                  ) -> list[dict]:
    """The user's listings, newest first. RAISES on a read failure.

    `before` is the last row of the previous page — `(updated_at, id)` — and
    what comes back is what follows THAT ROW. Keyset, not OFFSET: a save
    between two page loads shifts every row an OFFSET would count past, so the
    seller skips one listing and sees another twice. On a screen whose
    checkboxes drive a bulk reprice, that is worse than not paging at all.

    `statuses` narrows the read in SQL. Several callers throw away everything
    that is not live the moment the rows arrive -- the store sweep, the
    duplicate advisory -- and on a store bigger than
    `limit` that page is the wrong rows: a seller whose newest records are
    mostly drafts has their OLDER live listings fall off the end, and those
    are exactly the ones a sweep is for. Filtering here moves the boundary
    from "the newest N records" to "the first N matching ones".

    Not `[]`, which is what this used to answer and what every other read in
    this module still answers. "The seller's store" is the input to decisions
    that write, and an invented empty answer is indistinguishable from a
    seller who genuinely has nothing:

      - the eBay import matches incoming items against what it finds here and
        imports whatever it does not find. One failed read during a sync
        therefore imported a SECOND copy of the seller's entire eBay store,
        reported as a successful sync, leaving real duplicate listings to be
        merged by hand;
      - a release pass reports "released 0" as success;
      - a status sweep reports checking a store it never read;
      - the session-id migration reports nothing to migrate.

    Callers that genuinely tolerate an empty answer call
    list_listings_best_effort, so the decision sits at the call site where
    someone can see what it costs.

    A Shop Mode scan (status SCANNED) is left out unless `include_scanned`,
    because it is not a listing and the seller never asked for it — see
    SCANNED for why that is the default rather than each caller's to remember.
    `statuses` overrides it: an explicit allowlist already says what it wants.
    Pass `include_scanned=True` only to enumerate every row a user owns, which
    is what a deletion or a migration needs.
    """
    eng = _get_engine()
    # No database configured is a configuration, not a failure: nothing is
    # persisted, so the store really is empty and /api/health says why.
    if eng is None:
        return []
    try:
        with Session(eng) as s:
            q = select(ListingRecord)
            if user_id is not None:
                q = q.where(ListingRecord.user_id == user_id)
            if statuses is not None:
                q = q.where(ListingRecord.status.in_(statuses))
            elif not include_scanned:
                # Only when the caller did not name its own statuses: an
                # explicit allowlist already says what it wants, and SCANNED
                # is not in any of them. Excluded in SQL rather than after the
                # fetch because this read is paged -- dropping rows from a
                # page in Python would make `limit + 1` mis-report whether
                # there are more, and skip rows across a keyset cursor.
                q = q.where(ListingRecord.status != SCANNED)
            if before is not None:
                q = q.where(_page_after(before, ListingRecord.updated_at,
                                        ListingRecord.id))
            q = q.order_by(ListingRecord.updated_at.desc(),
                           ListingRecord.id.desc()).limit(limit)
            rows = s.execute(q).scalars().all()
            return [_record_to_dict(r) for r in rows]
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: list_listings failed: {exc}")
        raise StorageUnavailable(
            "We couldn’t load your listings just now — this doesn’t mean you "
            "don’t have any. Try again in a moment.") from exc


def list_listings_best_effort(limit: int = 50,
                              user_id: Optional[str] = None,
                              statuses: Optional[tuple[str, ...]] = None,
                              include_scanned: bool = False
                              ) -> list[dict]:
    """list_listings, but an unreadable store answers `[]`.

    Only for callers where an empty result degrades the answer rather than
    changing what gets written — a metrics panel with no numbers in it, a
    weight lookup that falls back to asking. Never for anything that decides
    what to create, release, or end.
    """
    try:
        return list_listings(limit=limit, user_id=user_id, statuses=statuses,
                             include_scanned=include_scanned)
    except StorageUnavailable:
        return []


# How many ids one lookup may name. Not a product limit -- every route that
# reaches this already caps what a client may send -- but the line that makes
# forgetting to do so a test failure. See get_listings.
_MAX_IDS_PER_LOOKUP = 500


def get_listings(listing_ids: Sequence[str], user_id: str) -> list[dict]:
    """The seller's listings among `listing_ids`, in one query.

    RAISES on a read failure, like every other read whose blank would be a
    claim: the caller is a bulk action, and an empty answer there is reported
    to the seller as "Listing not found." against every listing they ticked.

    Ownership is enforced in the read rather than left to the caller, so a
    bulk route cannot forget it. An id that is absent from the result is
    genuinely absent or genuinely not theirs -- which is a real answer, and
    the reason this asks for the ids instead of filtering a page of the
    store: the page is ordered newest-first, so on a store past the list cap
    a ticked listing only has to be edited past by the cap's worth of others
    between opening the screen and pressing the button to be reported as one
    that does not exist.
    """
    ids = [str(i) for i in listing_ids if str(i)]
    if not ids:
        return []
    if len(ids) > _MAX_IDS_PER_LOOKUP:
        # The backstop under each route's own cap, so a future caller that
        # passes a client's list straight through fails loudly in a test
        # rather than quietly turning one request into an enormous IN (...).
        # It refuses rather than truncating: `mark_notifications_read` can
        # silently cap because a seller who wanted the other twenty taps
        # again, but a truncated lookup here reaches them as "Listing not
        # found." per listing -- a read limitation reported as absence.
        raise ValueError(
            f"get_listings was asked for {len(ids)} ids; bound the caller's "
            f"input (max {_MAX_IDS_PER_LOOKUP})")
    eng = _get_engine()
    if eng is None:
        return []
    try:
        with Session(eng) as s:
            rows = s.execute(
                select(ListingRecord)
                .where(ListingRecord.user_id == user_id)
                .where(ListingRecord.id.in_(ids))
            ).scalars().all()
            return [_record_to_dict(r) for r in rows]
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: get_listings failed: {exc}")
        raise StorageUnavailable(
            "We couldn’t look those listings up just now — they haven’t gone "
            "anywhere. Try again in a moment.") from exc


def list_releasable_listings(user_id: str, account: str,
                             include_unowned: bool = False,
                             limit: int = 1000,
                             account_id: str = "") -> list[dict]:
    """Records the unlink pass should consider — oldest first.

    RAISES on a read failure, like every other read whose blank would be a
    claim: an empty answer here is reported to the seller as an unlink that
    ran and found nothing, leaving the banner up with no explanation.

    A deliberate SUPERSET of `ebay_account.releasable`, which stays the single
    place the decision is made — this only narrows what has to be read. The
    caller filters, so widening this can never release something the predicate
    would refuse.

    Oldest first because that is where the previous account's listings are: a
    record from a store the seller has since disconnected has not been touched
    since. The old pass read the newest LIST_CAP records and filtered, so on a
    store past that cap it looked at precisely the wrong end — the banner
    counted twelve in SQL and the button unlinked seven, every time.
    """
    account = (account or "").strip()
    account_id = (account_id or "").strip()
    eng = _get_engine()
    if eng is None:
        return []
    try:
        with Session(eng) as s:
            # Stamped with somebody else's name. The sentinel a switch writes
            # is just another name, so it lands here too.
            foreign = _other_ebay_owner(account, account_id)
            where = foreign
            if include_unowned:
                # No owner recorded at all. Not narrowed to records carrying
                # an eBay id: `releasable` also accepts a `marketplaces.ebay`
                # entry, and this query only has to be wide enough to contain
                # every record that predicate would say yes to.
                where = or_(foreign, _no_ebay_owner())
            rows = s.execute(
                select(ListingRecord)
                .where(ListingRecord.user_id == user_id)
                .where(where)
                .order_by(ListingRecord.updated_at.asc())
                .limit(limit)
            ).scalars().all()
            return [_record_to_dict(r) for r in rows]
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: list_releasable_listings failed: {exc}")
        raise StorageUnavailable(
            "We couldn’t check which listings belong to the old account just "
            "now. Try again in a moment.") from exc


def count_listings(user_id: str,
                   statuses: Optional[tuple[str, ...]] = None,
                   include_scanned: bool = False) -> int:
    """How many listings this user has, optionally only in `statuses`.

    Counts what `list_listings` shows, which means Shop Mode scans are left
    out (see SCANNED). They have to agree: this is the number in the
    delete-account dialog, and a seller with twelve listings and thirty-five
    scans read "47 listings" against a grid showing twelve. The DELETION is
    unaffected either way — it removes every row keyed to the user in one
    statement, scans included, and does not enumerate them to do it.

    RAISES on a read failure, for the same reason `list_listings` does and
    with more at stake: the caller is the delete-account dialog, and a zero it
    invented suppresses the "anything already published stays live on eBay"
    warning that is the whole reason that dialog exists.

    Counted in the database, not by measuring a page. The two numbers used to
    come from `len(list_listings(limit=LIST_CAP))`, which fetched every
    listing's JSON blob over a cross-region link to produce two integers --
    and, worse, told a seller with more records than the cap that they were
    about to erase fewer than they have, live ones included. There is no cap
    that fixes that: a count is either a count or a floor with no label.
    """
    eng = _get_engine()
    # No database configured is a configuration, not a failure -- nothing is
    # persisted, so the store really is empty. Same rule as list_listings.
    if eng is None:
        return 0
    try:
        with Session(eng) as s:
            q = (select(func.count()).select_from(ListingRecord)
                 .where(ListingRecord.user_id == user_id))
            if statuses is not None:
                q = q.where(ListingRecord.status.in_(statuses))
            elif not include_scanned:
                q = q.where(ListingRecord.status != SCANNED)
            return int(s.execute(q).scalar_one() or 0)
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: count_listings failed: {exc}")
        raise StorageUnavailable(
            "We couldn’t count your listings just now — this doesn’t mean you "
            "don’t have any. Try again in a moment.") from exc


def all_listing_ids() -> Optional[set[str]]:
    """Every known listing id — lets the app tell real listing dirs from
    orphaned bulk staging / abandoned uploads on disk. Returns None (not an
    empty set) when there's no DB or the read fails, so callers can safely skip
    cleanup rather than mistake every dir for an orphan."""
    try:
        eng = _get_engine()
        if eng is None:
            return None
        with Session(eng) as s:
            return set(s.execute(select(ListingRecord.id)).scalars().all())
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: all_listing_ids failed: {exc}")
        return None


# --- users -----------------------------------------------------------------

def _user_to_dict(u: User) -> dict:
    return {"id": u.id, "email": u.email,
            "display_name": getattr(u, "display_name", "") or "",
            # auth.current_user compares this against the token's `iat`. It
            # rides along here rather than being fetched separately because
            # this dict is already the per-request read.
            "sessions_valid_from": getattr(u, "sessions_valid_from", None),
            # Read from the row on EVERY request (this dict is the per-request
            # read), so revoking superadmin or disabling an account takes
            # effect on the next request — no JWT claim to wait out.
            "role": getattr(u, "role", None) or "user",
            "disabled_at": getattr(u, "disabled_at", None),
            # The sessions logged out of, for auth.current_user, which drops
            # this key before any handler sees the dict.
            "revoked_sids": [list(e) for e in (getattr(u, "revoked_sids", None)
                                               or [])],
            "created_at": u.created_at.isoformat()}


def update_user(user_id: str, display_name: Optional[str] = None) -> Optional[dict]:
    """Update profile fields; returns the updated user dict (or None)."""
    try:
        eng = _get_engine()
        if eng is None:
            return None
        with Session(eng) as s:
            u = s.get(User, user_id)
            if not u:
                return None
            if display_name is not None:
                u.display_name = display_name[:80]
            s.commit()
            return _user_to_dict(u)
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: update_user failed: {exc}")
        return None


# Sentinel so callers can tell "email taken" (user error, 409) apart from
# "database broken" (server error, 503).
EMAIL_TAKEN = object()


def get_prefs(user_id: str) -> dict:
    """The user's new-listing defaults. RAISES on a read failure.

    `{}` used to mean both "this seller has saved nothing" and "the read
    threw", and Settings is the one screen whose entire job is to say what is
    saved. With the failure swallowed, the panel rendered the app's fallback
    weight, dimensions, quantity, condition and pricing strategy as the
    seller's own -- and the browser's prepared error state ("this isn't what
    you have saved", with a retry) could never fire, because the server never
    let it.

    It does not stop there: saving MERGES, so a seller looking at those
    fallbacks who changes one field and presses Save writes the whole set
    over their real defaults -- the weight they measured, the ship-from
    address, the pricing strategy -- because a read failed a minute earlier.

    Callers that genuinely tolerate a blank answer call get_prefs_best_effort,
    so the decision sits at the call site where someone can see what it costs.
    """
    eng = _get_engine()
    # No database configured is a configuration, not a failure: nothing is
    # persisted, so there really are no saved defaults.
    if eng is None:
        return {}
    try:
        with Session(eng) as s:
            u = s.get(User, user_id)
            return dict(u.prefs) if u and isinstance(u.prefs, dict) else {}
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: get_prefs failed: {exc}")
        raise StorageUnavailable(
            "We couldn’t load your saved defaults just now. Try again in a "
            "moment.") from exc


def get_prefs_best_effort(user_id: str) -> dict:
    """get_prefs, but an unreadable row answers `{}`.

    Only for callers where missing defaults degrade the answer rather than
    making a claim: pre-filling a draft, choosing a pricing strategy, filling
    the gaps in a ship-from address the caller also supplies. Never for
    anything that reports to the seller what they have saved.
    """
    try:
        return get_prefs(user_id)
    except StorageUnavailable:
        return {}


def save_prefs(user_id: str, prefs: dict) -> dict:
    """Merge new values into the user's defaults; returns the merged dict.

    RAISES on a write failure. `{}` still means "no database configured" or
    "no such user", which the caller surfaces -- but it used to mean a failed
    write as well, and the route only refused when there was no database at
    all. A database that was configured but broken took the other branch, so
    a write that never landed came back `{"ok": true}` and the seller closed
    Settings believing their defaults were saved.
    """
    eng = _get_engine()
    if eng is None:
        return {}
    try:
        with Session(eng) as s:
            # Locked: `prefs` holds several independent things (defaults,
            # saved views, dismissals), and two unlocked merges that overlap
            # both start from the same old copy -- the later commit erases the
            # earlier one's key. Same reason as mutate_listing_data.
            u = s.get(User, user_id, with_for_update=True)
            if u is None:
                return {}
            merged = dict(u.prefs) if isinstance(u.prefs, dict) else {}
            merged.update(prefs)
            u.prefs = merged
            s.commit()
            return merged
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: save_prefs failed: {exc}")
        raise StorageUnavailable(
            "We couldn’t save your defaults just now — nothing was changed. "
            "Try again in a moment.") from exc


# Where the duplicate card's "Dismiss all" is remembered, inside the same
# per-user JSON the defaults live in. A reserved key rather than a column of
# its own: it is a handful of short digests, it is read on exactly one screen,
# and a table would need a migration to hold what `prefs` already holds. It is
# unreachable from POST /api/prefs, which stores only its own whitelist, so
# the Settings screen can never write or clear it by accident.
_DISMISSED_DUPLICATES = "duplicates_dismissed"


def duplicate_dismissals(user_id: str, strict: bool = False) -> dict:
    """{group fingerprint: when the seller waved it away}.

    Best-effort by default, and deliberately so: this decides whether an
    ADVISORY card is hidden, and a read that fell over must fail towards
    showing the seller their possible duplicates rather than towards silently
    swallowing them.

    `strict=True` for the read that precedes a write — see
    save_duplicate_dismissals, where `{}` from a broken read would not hide a
    card, it would erase what the seller already dismissed.
    """
    prefs = get_prefs(user_id) if strict else get_prefs_best_effort(user_id)
    stored = prefs.get(_DISMISSED_DUPLICATES)
    if not isinstance(stored, dict):
        return {}
    return {str(k): str(v) for k, v in stored.items() if k}


def save_duplicate_dismissals(user_id: str, dismissals: dict) -> bool:
    """Replace the dismissal ledger; True when the write landed.

    RAISES StorageUnavailable on a write failure, like every other save here:
    a "don't remind me again" that quietly did not persist is the one outcome
    worse than not offering it, because the seller learns it is broken only
    when the card they dismissed is back tomorrow.
    """
    # save_prefs already answers `{}` for the two ways there is nowhere to
    # write — no database configured, no such user — and raises for the rest.
    return bool(save_prefs(user_id, {_DISMISSED_DUPLICATES: dict(dismissals)}))


# The seller's saved listing views — a name for a tab plus a set of filters,
# so "Nike under $20" or "drafts still missing photos" costs one tap tomorrow
# instead of being worked out again by scrolling.
#
# Same reserved-key arrangement as the dismissal ledger above, for the same
# reasons: a handful of small objects, read on one screen, and `prefs` already
# exists to hold exactly this. It is unreachable from POST /api/prefs, whose
# whitelist is scalars only, so the Settings screen can never overwrite a
# seller's saved views by saving a package weight.
#
# It rides the ACCOUNT rather than the browser deliberately — unlike the
# grid/list layout, which is a per-device viewing preference in localStorage.
# A named list the seller built is work, and work that only exists on the
# laptop it was made on is work they do twice.
_LISTING_VIEWS = "listing_views"


def saved_listing_views(user_id: str, strict: bool = False) -> list:
    """The seller's saved listing views, oldest first.

    Best-effort by default: these draw a strip of pills above the grid, and a
    read that fell over should cost the pills rather than the screen.

    `strict=True` for the read that precedes a write — see
    save_listing_views, where `[]` out of a broken read is not an empty strip,
    it is every view the seller ever saved, deleted.
    """
    prefs = get_prefs(user_id) if strict else get_prefs_best_effort(user_id)
    stored = prefs.get(_LISTING_VIEWS)
    return [v for v in stored if isinstance(v, dict)] if isinstance(stored, list) else []


def save_listing_views(user_id: str, views: list) -> bool:
    """Replace the seller's saved views; True when the write landed.

    RAISES StorageUnavailable on a write failure, like every other save here.
    A "Save view" that quietly did not persist is worse than not offering one:
    the seller finds out tomorrow, when the list they built is gone.
    """
    return bool(save_prefs(user_id, {_LISTING_VIEWS: list(views)}))


def create_user(user_id: str, email: str, password_hash: str):
    """Create a user. Returns the user dict, EMAIL_TAKEN, or None on DB error."""
    try:
        eng = _get_engine()
        if eng is None:
            return None
        with Session(eng) as s:
            if s.execute(select(User).where(User.email == email)).scalar_one_or_none():
                return EMAIL_TAKEN
            u = User(id=user_id, email=email, password_hash=password_hash, created_at=_now())
            s.add(u)
            try:
                s.commit()
            except IntegrityError as refused:
                # Two sign-ups for one address at once both passed the
                # check above; the unique index decided. That is a taken
                # address (409), not an outage (503) -- when the address is
                # what collided. Anything else a constraint refused (an id
                # collision) is a failure, reported like any other.
                s.rollback()
                if s.execute(select(User.id).where(User.email == email)).first():
                    return EMAIL_TAKEN
                log.warning(f"db: create_user failed: {refused}")
                return None
            return _user_to_dict(u)
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: create_user failed: {exc}")
        return None


def get_user_by_email(email: str) -> Optional[dict]:
    try:
        eng = _get_engine()
        if eng is None:
            return None
        with Session(eng) as s:
            u = s.execute(select(User).where(User.email == email)).scalar_one_or_none()
            if not u:
                return None
            d = _user_to_dict(u)
            d["password_hash"] = u.password_hash
            return d
    except Exception as exc:  # noqa: BLE001 - reported, never swallowed
        # Not None. None is "no account with that address", and the login
        # route says "Invalid email or password" to that -- so for the
        # thirty seconds the status cache took to notice an outage, a seller
        # typing the right password was told it was wrong. A lookup that
        # could not run is not an account that does not exist.
        log.warning(f"db: get_user_by_email failed: {exc}")
        raise StorageUnavailable(
            "Account service is temporarily unavailable (database error). "
            "Please try again shortly.") from exc


def get_user_by_id(user_id: str) -> Optional[dict]:
    try:
        eng = _get_engine()
        if eng is None:
            return None
        with Session(eng) as s:
            u = s.get(User, user_id)
            return _user_to_dict(u) if u else None
    except Exception as exc:  # noqa: BLE001 - reported, never swallowed
        # Not None. This is the end of every "who is asking" check in the app,
        # and None means "no valid session" — so swallowing a read failure
        # here logged every signed-in seller out server-side, silently: the
        # store rendered as the logged-out pitch, the bell reported nothing
        # sold, eBay reported itself disconnected, and writes came back as
        # 404s for a record that "belonged to someone else". A lookup that
        # could not run is not a session that does not exist.
        log.warning(f"db: get_user_by_id failed: {exc}")
        raise StorageUnavailable(
            "We couldn't verify your session just now. Try again in a "
            "moment.") from exc


def _next_session_stamp(u: "User",
                        at: Optional[_dt.datetime] = None) -> _dt.datetime:
    """Move the account to a new session generation; returns its stamp.

    Whole seconds (a token's `iat` is), and strictly later than the stamp it
    replaces: two revocations inside one second are two generations, so a
    token minted between them (auth.make_token's `rv`) is still refused by
    the second. Every writer of sessions_valid_from goes through here."""
    stamp = (at or _dt.datetime.now(_dt.timezone.utc)).replace(microsecond=0)
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=_dt.timezone.utc)
    previous = getattr(u, "sessions_valid_from", None)
    if previous is not None:
        if previous.tzinfo is None:
            previous = previous.replace(tzinfo=_dt.timezone.utc)
        stamp = max(stamp, previous.replace(microsecond=0)
                    + _dt.timedelta(seconds=1))
    u.sessions_valid_from = stamp
    # Every token of an older generation is refused already, so the single
    # sessions logged out of before it need no remembering.
    u.revoked_sids = None
    return stamp


# How many logged-out sessions an account's row remembers (revoke_session).
REVOKED_SESSIONS_KEPT = 50


def revoke_session(user_id: str, sid: str, until: int) -> None:
    """End ONE session of an account: the one a logout came from.

    Records [sid, until] on the row, where `until` is the epoch second after
    which no token of the session can be valid anyway
    (auth.logged_out_until), and drops entries already past theirs. A session already listed keeps
    the later of its two ends. When the list would pass
    REVOKED_SESSIONS_KEPT, the account moves to a new generation instead,
    which ends EVERY session -- failing closed, so the row read on every
    request stays small. An unknown account is a no-op: it has no sessions.

    RAISES on a storage failure. The logout route catches it: an ordinary
    sign-out still clears the device, and "Sign out everywhere" remains the
    strict control."""
    now = int(_now().timestamp())
    try:
        eng = _get_engine()
        if eng is None:
            raise StorageUnavailable(
                "Couldn't record the sign-out just now (database error).")
        with Session(eng) as s:
            u = s.get(User, user_id, with_for_update=True)
            if u is None:
                return
            ends: dict[str, int] = {}
            for entry in u.revoked_sids or []:
                if (isinstance(entry, (list, tuple)) and len(entry) == 2
                        and isinstance(entry[0], str)):
                    try:
                        ends[entry[0]] = max(int(entry[1]),
                                             ends.get(entry[0], 0))
                    except (TypeError, ValueError):
                        continue
            ends[sid] = max(int(until), ends.get(sid, 0))
            live = [[k, v] for k, v in ends.items() if v > now]
            if len(live) > REVOKED_SESSIONS_KEPT:
                _next_session_stamp(u)
            else:
                # A new list, not an edit of the old one: the JSON column
                # notices assignment, not mutation.
                u.revoked_sids = live
            s.commit()
    except StorageUnavailable:
        raise
    except Exception as exc:  # noqa: BLE001 - reported, never swallowed
        log.warning(f"db: revoke_session failed: {exc}")
        raise StorageUnavailable(
            "Couldn't record the sign-out just now (database error).") from exc


def revoke_sessions(user_id: str,
                    at: Optional[_dt.datetime] = None) -> _dt.datetime:
    """End every session issued before now. Returns the instant recorded.

    RAISES rather than reporting a failure as success. Telling a seller their
    other sessions are gone when the write never landed is the worst outcome
    available here: they stop looking, and whoever holds the token keeps it.
    An unknown user raises for the same reason -- there is no version of
    "nothing to revoke" that is safe to report as "revoked".
    """
    try:
        eng = _get_engine()
        if eng is None:
            raise StorageUnavailable(
                "Couldn't sign out your other sessions just now. Try again "
                "in a moment.")
        with Session(eng) as s:
            u = s.get(User, user_id)
            if u is None:
                raise StorageUnavailable(
                    "Couldn't sign out your other sessions just now. Try "
                    "again in a moment.")
            stamp = _next_session_stamp(u, at)
            s.commit()
            return stamp
    except StorageUnavailable:
        raise
    except Exception as exc:  # noqa: BLE001 - reported, never swallowed
        log.warning(f"db: revoke_sessions failed: {exc}")
        raise StorageUnavailable(
            "Couldn't sign out your other sessions just now. Try again in a "
            "moment.") from exc


_TICKET_UNAVAILABLE = ("Couldn't check that link just now (database error). "
                       "Try again in a moment.")


def spend_ticket(jti: str, expires_at: int) -> bool:
    """Record a single-use ticket as used. True the first time; False when
    it was spent already. `expires_at` is the ticket's own end (epoch
    seconds): the row is pruned after it, when the ticket is refused for its
    age anyway. Two uses at once cannot both win: the id is the primary key.

    RAISES on a storage failure, and with no database: an unrecorded spend
    is no spend, and a ticket must not be honoured twice for want of one."""
    try:
        eng = _get_engine()
        if eng is None:
            raise StorageUnavailable(_TICKET_UNAVAILABLE)
        ends = _dt.datetime.fromtimestamp(int(expires_at), _dt.timezone.utc)
        with Session(eng) as s:
            s.execute(delete(SpentTicket).where(SpentTicket.expires_at < _now()))
            s.add(SpentTicket(jti=jti, expires_at=ends))
            try:
                s.commit()
            except IntegrityError:
                s.rollback()
                return False
        return True
    except StorageUnavailable:
        raise
    except Exception as exc:  # noqa: BLE001 - reported, never swallowed
        log.warning(f"db: spend_ticket failed: {exc}")
        raise StorageUnavailable(_TICKET_UNAVAILABLE) from exc


# --- password reset and change ------------------------------------------------
#
# All strict: each RAISES StorageUnavailable rather than answering for a write
# or read that did not happen. A link must never be mailed for a token that
# was not stored, and "password updated" has to be true when it says so.

# How many links one account may be sent: in 15 minutes, and in a day.
RESET_LINKS_PER_15_MINUTES = 3
RESET_LINKS_PER_DAY = 8
# Spent and expired rows are kept this long (for the counts above, and for
# an operator asking "was a link sent?"), then pruned.
_RESET_ROWS_KEPT = _dt.timedelta(days=7)

_RESET_UNAVAILABLE = ("Account recovery is temporarily unavailable (database "
                      "error). Please try again shortly.")
_CHANGE_UNAVAILABLE = ("Couldn't change your password just now (database "
                       "error). Try again in a moment.")


def _recovery_failed(what: str, exc: Exception,
                     message: str = _RESET_UNAVAILABLE) -> StorageUnavailable:
    log.warning(f"db: {what} failed: {exc}")
    return StorageUnavailable(message)


def create_password_reset(user_id: str, token_hash: str,
                          ttl_minutes: int) -> bool:
    """Store a reset link's digest. False when the account has been sent its
    share of links (RESET_LINKS_PER_15_MINUTES, RESET_LINKS_PER_DAY): the
    caller then sends nothing, and says nothing different -- a refusal by
    address would let anyone block someone else's recovery. Also prunes
    rows long past their expiry. RAISES on a storage failure."""
    now = _now()
    try:
        eng = _get_engine()
        if eng is None:
            raise StorageUnavailable(_RESET_UNAVAILABLE)
        with Session(eng) as s:
            # The account's row, locked: two requests for one account at the
            # same moment are counted one after the other (Postgres; SQLite
            # serialises writers anyway).
            if s.get(User, user_id, with_for_update=True) is None:
                return False
            s.execute(delete(PasswordReset).where(
                PasswordReset.expires_at < now - _RESET_ROWS_KEPT))
            recent = s.execute(select(func.count()).select_from(PasswordReset)
                               .where(PasswordReset.user_id == user_id,
                                      PasswordReset.created_at
                                      > now - _dt.timedelta(minutes=15))
                               ).scalar_one()
            today = s.execute(select(func.count()).select_from(PasswordReset)
                              .where(PasswordReset.user_id == user_id,
                                     PasswordReset.created_at
                                     > now - _dt.timedelta(days=1))
                              ).scalar_one()
            if recent >= RESET_LINKS_PER_15_MINUTES or today >= RESET_LINKS_PER_DAY:
                s.commit()      # keep the prune
                return False
            s.add(PasswordReset(
                id=_uuid.uuid4().hex, user_id=user_id, token_hash=token_hash,
                created_at=now,
                expires_at=now + _dt.timedelta(minutes=max(1, int(ttl_minutes)))))
            s.commit()
            return True
    except StorageUnavailable:
        raise
    except Exception as exc:  # noqa: BLE001 - reported, never swallowed
        raise _recovery_failed("create_password_reset", exc) from exc


def password_reset_account(token_hash: str) -> Optional[dict]:
    """{"id", "email"} of the account a LIVE link belongs to; None for a link
    that is unknown, spent, expired, or for a missing or disabled account --
    one answer for all of them. Reads only: lets the route check the new
    password against the address, and skip bcrypt for a dead link, before
    anything is spent. RAISES on a storage failure."""
    now = _now()
    try:
        eng = _get_engine()
        if eng is None:
            raise StorageUnavailable(_RESET_UNAVAILABLE)
        with Session(eng) as s:
            row = s.execute(select(PasswordReset).where(
                PasswordReset.token_hash == token_hash,
                PasswordReset.used_at.is_(None),
                PasswordReset.expires_at > now)).scalar_one_or_none()
            if row is None:
                return None
            u = s.get(User, row.user_id)
            if u is None or u.disabled_at is not None:
                return None
            return {"id": u.id, "email": u.email}
    except StorageUnavailable:
        raise
    except Exception as exc:  # noqa: BLE001 - reported, never swallowed
        raise _recovery_failed("password_reset_account", exc) from exc


def reset_password(token_hash: str, password_hash: str) -> Optional[dict]:
    """Spend a live link and set the account's password, in one transaction.

    None when the link is not live, or its account is missing or disabled
    (nothing is written then). Otherwise the hash is replaced, every session
    of the account is revoked (a new generation, see _next_session_stamp),
    and every other outstanding link of the account is spent too. Returns
    the account's row as get_user_by_id does, under its new generation, for
    the session the route starts.

    The spend is a guarded UPDATE whose row count decides: two requests
    racing with one link cannot both see it live. RAISES on a storage
    failure, so "password updated" is never said of a write that did not
    land."""
    now = _now()
    try:
        eng = _get_engine()
        if eng is None:
            raise StorageUnavailable(_RESET_UNAVAILABLE)
        with Session(eng) as s:
            row = s.execute(select(PasswordReset.user_id).where(
                PasswordReset.token_hash == token_hash)).first()
            if row is None:
                return None
            spent = s.execute(update(PasswordReset).where(
                PasswordReset.token_hash == token_hash,
                PasswordReset.used_at.is_(None),
                PasswordReset.expires_at > now).values(used_at=now))
            if spent.rowcount != 1:
                s.rollback()
                return None
            u = s.get(User, row.user_id, with_for_update=True)
            if u is None or u.disabled_at is not None:
                s.rollback()
                return None
            u.password_hash = password_hash
            _next_session_stamp(u)
            account = _user_to_dict(u)
            s.execute(update(PasswordReset).where(
                PasswordReset.user_id == u.id,
                PasswordReset.used_at.is_(None)).values(used_at=now))
            s.commit()
            return account
    except StorageUnavailable:
        raise
    except Exception as exc:  # noqa: BLE001 - reported, never swallowed
        raise _recovery_failed("reset_password", exc) from exc


def set_password(user_id: str, password_hash: str) -> _dt.datetime:
    """A signed-in seller's new password: the hash, a new session generation
    (every other session ends) and every outstanding reset link spent, in
    one transaction. Returns the new stamp, which the caller's fresh session
    is minted under. RAISES on a storage failure or an unknown account."""
    now = _now()
    try:
        eng = _get_engine()
        if eng is None:
            raise StorageUnavailable(_CHANGE_UNAVAILABLE)
        with Session(eng) as s:
            u = s.get(User, user_id, with_for_update=True)
            if u is None:
                raise StorageUnavailable(_CHANGE_UNAVAILABLE)
            u.password_hash = password_hash
            stamp = _next_session_stamp(u)
            s.execute(update(PasswordReset).where(
                PasswordReset.user_id == user_id,
                PasswordReset.used_at.is_(None)).values(used_at=now))
            s.commit()
            return stamp
    except StorageUnavailable:
        raise
    except Exception as exc:  # noqa: BLE001 - reported, never swallowed
        raise _recovery_failed("set_password", exc,
                               _CHANGE_UNAVAILABLE) from exc


def set_user_role(user_id: str, role: str) -> Optional[dict]:
    """Grant or revoke the operator console. Returns the updated user dict,
    or None for an unknown user; RAISES when the write did not commit.

    Strict like revoke_sessions and for the same reason: "you are (or are no
    longer) a superadmin" reported on a write that never landed is a claim
    somebody acts on. Only scripts/grant_superadmin.py and the tests call
    this — there is deliberately no route that does.
    """
    if role not in ("user", "superadmin"):
        raise ValueError(f"unknown role: {role!r}")
    try:
        eng = _get_engine()
        if eng is None:
            raise StorageUnavailable("no database configured")
        with Session(eng) as s:
            u = s.get(User, user_id)
            if u is None:
                return None
            u.role = role
            s.commit()
            return _user_to_dict(u)
    except StorageUnavailable:
        raise
    except Exception as exc:  # noqa: BLE001 - reported, never swallowed
        log.warning(f"db: set_user_role failed: {exc}")
        raise StorageUnavailable("couldn't update the account's role") from exc


def set_user_disabled(user_id: str, disabled: bool) -> Optional[dict]:
    """Lock an account out (or back in). Returns the updated user dict, or
    None for an unknown user; RAISES when the write did not commit.

    Strict for the same reason as revoke_sessions: telling an operator an
    account is locked when the write never landed means they stop looking
    while the account keeps working.
    """
    try:
        eng = _get_engine()
        if eng is None:
            raise StorageUnavailable("no database configured")
        with Session(eng) as s:
            u = s.get(User, user_id)
            if u is None:
                return None
            u.disabled_at = _now() if disabled else None
            s.commit()
            return _user_to_dict(u)
    except StorageUnavailable:
        raise
    except Exception as exc:  # noqa: BLE001 - reported, never swallowed
        log.warning(f"db: set_user_disabled failed: {exc}")
        raise StorageUnavailable("couldn't update the account's status") from exc


def last_sweep(user_id: str) -> Optional[_dt.datetime]:
    """When this account last ran the eBay per-item sweeps, or None if never.

    Raises StorageUnavailable rather than answering None when the record
    cannot be read. None means "never swept", which grants a sweep -- so
    reporting an outage as None is how a database blip would turn into ~100
    Trading calls per account against an allowance shared by every seller.
    The caller (services/sync_guard) refuses the background sweep instead.
    """
    try:
        eng = _get_engine()
        if eng is None:
            raise StorageUnavailable("no database configured")
        with Session(eng) as s:
            u = s.get(User, user_id)
            if u is None:
                # A signed-in caller whose row is missing is not "has never
                # swept"; it is a read that did not find what it was told
                # exists. Same reasoning as revoke_sessions.
                raise StorageUnavailable("no such account")
            return getattr(u, "last_sweep_at", None)
    except StorageUnavailable:
        raise
    except Exception as exc:  # noqa: BLE001 - reported, never swallowed
        log.warning(f"db: last_sweep failed: {exc}")
        raise StorageUnavailable("couldn't read the sweep mark") from exc


def mark_sweep(user_id: str, at: Optional[_dt.datetime] = None) -> _dt.datetime:
    """Record that this account is spending its eBay sweep allowance now.

    Written BEFORE the sweep runs and raising when it cannot be written: a
    spend that was not recorded cannot be rationed, and the next process to
    start would grant the same account another one. `at` is for tests and for
    an operator ageing a mark deliberately.
    """
    stamp = (at or _dt.datetime.now(_dt.timezone.utc)).replace(microsecond=0)
    try:
        eng = _get_engine()
        if eng is None:
            raise StorageUnavailable("no database configured")
        with Session(eng) as s:
            u = s.get(User, user_id)
            if u is None:
                raise StorageUnavailable("no such account")
            u.last_sweep_at = stamp
            s.commit()
            return stamp
    except StorageUnavailable:
        raise
    except Exception as exc:  # noqa: BLE001 - reported, never swallowed
        log.warning(f"db: mark_sweep failed: {exc}")
        raise StorageUnavailable("couldn't record the sweep mark") from exc


def get_password_hash(user_id: str) -> Optional[str]:
    """The stored bcrypt hash for a user (None if absent). Kept separate from
    get_user_by_id so the hash never rides along in a dict that gets returned
    to a client by accident."""
    try:
        eng = _get_engine()
        if eng is None:
            return None
        with Session(eng) as s:
            u = s.get(User, user_id)
            return u.password_hash if u else None
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: get_password_hash failed: {exc}")
        return None


def delete_user(user_id: str) -> Optional[list[str]]:
    """Erase a user and everything keyed to them, in one transaction.

    Returns the ids of the deleted listings so the caller can purge their
    photos from disk and R2; returns None if nothing was deleted (no such
    user, no DB, or the delete failed).

    This is the one function in this module that must NOT fail quietly. The
    module-wide rule is "a database problem never breaks a request", but a
    delete that silently does nothing while telling the user their account is
    gone is exactly the trap this feature exists to avoid — so failure is
    reported and the caller surfaces it.

    No table here has a foreign key to users, so nothing cascades on its own;
    every table keyed to a user is cleared explicitly below. When a table is
    added to this module it MUST be added here too — Apple's account-deletion
    requirement (App Store guideline 5.1.1(v)) and every privacy policy we
    publish promise that "delete my account" leaves nothing behind. Leaving a
    marketplace refresh token behind is worse than a stale row: it is a live
    credential for someone else's eBay/Etsy/Depop account.
    """
    try:
        eng = _get_engine()
        if eng is None:
            return None
        with Session(eng) as s:
            u = s.get(User, user_id)
            if u is None:
                return None
            # Select only the ids, then delete set-wise. Loading whole rows to
            # collect ids would pull every listing's JSON blob across the wire
            # (a synced store is thousands of them) just to throw it away, and
            # ORM-deleting them one at a time would issue a statement each.
            listing_ids = list(s.execute(
                select(ListingRecord.id).where(ListingRecord.user_id == user_id)
            ).scalars().all())
            s.execute(
                delete(ListingRecord).where(ListingRecord.user_id == user_id))
            s.execute(delete(EbayAccount).where(EbayAccount.user_id == user_id))
            # Etsy/Depop/every future marketplace: these rows hold live OAuth
            # refresh tokens, so they are the most important thing to erase.
            s.execute(delete(MarketplaceAccount)
                      .where(MarketplaceAccount.user_id == user_id))
            # Billing: the balance row and its ledger. The ledger is an audit
            # trail, but it is keyed to a person who asked to be forgotten and
            # holds no money of ours — Stripe keeps the payment record it is
            # legally required to keep, independently of this table.
            s.execute(delete(TokenLedger).where(TokenLedger.user_id == user_id))
            s.execute(delete(TokenAccount).where(TokenAccount.user_id == user_id))
            s.execute(delete(Notification).where(Notification.user_id == user_id))
            s.execute(delete(BgRemovalUsage)
                      .where(BgRemovalUsage.user_id == user_id))
            s.execute(delete(CutoutPhoto)
                      .where(CutoutPhoto.user_id == user_id))
            # Bought labels carry a buyer's name and address; they go with
            # the seller who bought them.
            s.execute(delete(ShippingLabel).where(ShippingLabel.user_id == user_id))
            # The seller's eBay sale events, mirrored here (SaleEvent). Not
            # personal data about anyone else, but keyed to the person who
            # asked to be forgotten.
            s.execute(delete(SaleEvent).where(SaleEvent.user_id == user_id))
            # The seller's own reference links: their URL and their note. A
            # GLOBAL reference is a superadmin's contribution to every draft
            # and carries account_id "", so it is never matched here.
            s.execute(delete(ExpertKnowledge).where(
                ExpertKnowledge.scope == "account",
                ExpertKnowledge.account_id == user_id))
            s.execute(delete(PasswordReset).where(PasswordReset.user_id == user_id))
            s.execute(delete(User).where(User.id == user_id))  # prefs ride along
            # In THIS transaction, before the commit: the rows that name these
            # photos are about to stop existing, so the obligation to erase
            # them has to become durable at the same instant. Queued after the
            # commit there is a window — small, but the state it produces
            # (rows gone, debt unrecorded) is undetectable afterwards.
            _queue_media_purges(s, user_id, listing_ids)
            # The error log keeps the bug and loses the person: the row
            # outlives the account on purpose (see ErrorEvent), the id that
            # ties it to someone does not.
            s.execute(update(ErrorEvent).where(ErrorEvent.user_id == user_id)
                      .values(user_id=""))
            # Tables other packages keep per account (see the seam).
            _erase_account_extras(s, user_id, listing_ids)
            # The AI agreements the seller gave or withdrew, and their own AI
            # usage counters (keyed by scope, not by a user_id column, so the
            # seam's table list cannot reach them).
            _ai_forget_account(s, user_id)
            s.commit()
            return listing_ids
    except Exception as exc:  # noqa: BLE001 - reported, not swallowed
        log.warning(f"db: delete_user failed: {exc}")
        return None


# How many listing ids go into one queue statement. Chosen for SQLite's
# default 999-host-parameter ceiling with room to spare; Postgres allows far
# more, and the round-trip saving is already flat by this point.
_PURGE_BATCH = 400


def _queue_media_purges(session, user_id: str, listing_ids: list[str]) -> None:
    """Record, in the caller's open transaction, that these listings' photos
    are still in storage.

    Set-wise, in batches, NOT row by row. `session.merge()` per listing issues
    a SELECT and an INSERT each: a 2,000-listing account is four thousand
    serial round trips inside the open delete transaction, which against a
    cross-region Postgres is long enough to hit a statement timeout — and then
    the whole deletion rolls back and the seller is told it failed. The
    listings themselves are already deleted set-wise a few lines up, for the
    same reason.

    The delete before the insert is not an optimisation: a listing whose purge
    keeps failing still has its row, and re-queueing it must not collide with
    the primary key. Deleting first re-arms it from zero attempts, which is
    right — this is a fresh request to erase the same objects.

    Raising here fails the whole delete, which is the intended behaviour:
    better to tell the seller the deletion did not happen than to delete the
    rows and lose track of the photos.
    """
    now = _now()
    for start in range(0, len(listing_ids), _PURGE_BATCH):
        batch = listing_ids[start:start + _PURGE_BATCH]
        session.execute(
            delete(MediaPurge).where(MediaPurge.listing_id.in_(batch)))
        session.execute(
            MediaPurge.__table__.insert(),
            [{"listing_id": lid, "user_id": user_id or "", "attempts": 0,
              "last_error": "", "requested_at": now} for lid in batch])


def pending_media_purges(limit: int = 500, *, due: bool = False,
                         stuck_first: bool = False) -> list[dict]:
    """Photos still owed an erasure, least-tried first. `[]` on a read
    failure -- the pass simply runs again later, and inventing work is worse
    than skipping a round.

    Least-tried first, then oldest: read oldest-first, a few hundred rows
    the bucket will never delete filled every page for ever and nothing
    behind them was attempted. `due` leaves out rows still waiting out a
    retry delay (the drain pass asks for that); the default is every row
    owed, which is what the operator and the count see. `stuck_first` turns
    the order round for the console, where the most-failed rows are the
    ones to look at."""
    try:
        eng = _get_engine()
        if eng is None:
            return []
        with Session(eng) as s:
            q = select(MediaPurge)
            if due:
                q = q.where(or_(MediaPurge.next_attempt_at.is_(None),
                                MediaPurge.next_attempt_at <= _now()))
            tries = (MediaPurge.attempts.desc() if stuck_first
                     else MediaPurge.attempts.asc())
            rows = s.execute(
                q.order_by(tries, MediaPurge.requested_at.asc(),
                           MediaPurge.listing_id.asc())
                .limit(limit)).scalars().all()
            return [{"listing_id": r.listing_id, "user_id": r.user_id or "",
                     "attempts": r.attempts or 0,
                     "last_error": r.last_error or "",
                     "requested_at": _iso_utc(r.requested_at),
                     "next_attempt_at": _iso_utc(r.next_attempt_at)}
                    for r in rows]
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: pending_media_purges failed: {exc}")
        return []


def count_pending_media_purges() -> int:
    """How many photo erasures are still owed. RAISES on a read failure.

    Separate from `pending_media_purges` above on purpose. That one feeds the
    drain loop, where `[]` on a failure is the right answer and is documented
    as such: a worker that cannot read the queue has nothing to do this pass,
    which is the same action as an empty queue, and the next pass looks again.

    This one feeds a REPORT — `/api/admin/diagnostics`, where the operator is
    told to watch the number because one that does not come back down is a
    promise already made to somebody. Zero there means "nothing is owed", and
    a failed read must not be able to say it. A COUNT rather than len() of a
    page, so the answer is the whole queue rather than the first thousand.
    """
    eng = _get_engine()
    if eng is None:
        return 0
    try:
        with Session(eng) as s:
            return int(s.execute(
                select(func.count()).select_from(MediaPurge)).scalar() or 0)
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: count_pending_media_purges failed: {exc}")
        raise StorageUnavailable("couldn’t count the media purge backlog") from exc


def count_pending_deletion_notices() -> int:
    """How many eBay deletion notices are still unresolved. RAISES on a read
    failure, for the same reason as the count above."""
    eng = _get_engine()
    if eng is None:
        return 0
    try:
        with Session(eng) as s:
            # Same filter as pending_deletion_notices: a "failed" notice is
            # still owed -- it stopped being retried, which is precisely when
            # somebody has to look at it.
            return int(s.execute(
                select(func.count()).select_from(DeletionNotice)
                .where(DeletionNotice.state.in_(("pending", "failed")))
            ).scalar() or 0)
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: count_pending_deletion_notices failed: {exc}")
        raise StorageUnavailable("couldn’t count the deletion-notice backlog") from exc


def finish_media_purge(listing_id: str) -> None:
    """The photos are gone; drop the debt. Only ever called after a purge
    that raised nothing."""
    try:
        eng = _get_engine()
        if eng is None:
            return
        with Session(eng) as s:
            s.execute(delete(MediaPurge)
                      .where(MediaPurge.listing_id == listing_id))
            s.commit()
    except Exception as exc:  # noqa: BLE001
        # The row survives, so the next pass tries again. Purging twice is
        # harmless -- both deletes are by prefix and idempotent -- while
        # dropping the row on a failed write would lose the obligation.
        log.warning(f"db: finish_media_purge failed: {exc}")


def note_media_purge_failure(listing_id: str, error: str) -> None:
    """Count an attempt and keep the row. There is deliberately no give-up
    threshold: nothing else remembers these objects exist, so a purge that
    stops being retried is a purge that never happens. What it does get is
    a wait before the next try (erasure_retry_delay), so a row that fails
    every time stops being retried on every pass."""
    try:
        eng = _get_engine()
        if eng is None:
            return
        with Session(eng) as s:
            row = s.get(MediaPurge, listing_id)
            if row is None:
                return
            row.attempts = (row.attempts or 0) + 1
            row.last_error = (error or "")[:255]
            row.next_attempt_at = _now() + erasure_retry_delay(row.attempts)
            s.commit()
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: note_media_purge_failure failed: {exc}")


# --- eBay accounts ---------------------------------------------------------

_EBAY_FIELDS = (
    "refresh_token", "ebay_user_id", "ebay_username", "ebay_email",
    "fulfillment_policy_id", "payment_policy_id",
    "return_policy_id", "merchant_location_key", "ship_from_postal",
    "granted_scopes",
)


def save_ebay_account(user_id: str, **fields) -> None:
    """Create/update a user's eBay connection.

    Raises StorageUnavailable when the write did not commit. That is the
    point: this used to swallow every failure and return None, which a caller
    cannot tell from a clean commit — so the OAuth callback redirected to
    "eBay connected" and Settings answered {"ok": true} while nothing had
    been stored. The seller then believes the work is done and stops
    checking, and the next publish fails for a reason that makes no sense on
    a screen that says connected.

    Strict is the DEFAULT so that a call site nobody thought about gets the
    safe behaviour. Writes that are genuinely optional — caching something
    eBay can be asked for again — call save_ebay_account_best_effort, which
    says so in its name.
    """
    try:
        eng = _get_engine()
        if eng is None:
            # No database configured at all is this app's supported
            # single-box mode, not a failure to report.
            return
        with Session(eng) as s:
            acct = s.get(EbayAccount, user_id)
            if acct is None:
                acct = EbayAccount(user_id=user_id)
                s.add(acct)
            for key in _EBAY_FIELDS:
                if key in fields and fields[key] is not None:
                    value = fields[key]
                    if key == "refresh_token":
                        value = crypto.encrypt(value)
                    setattr(acct, key, value)
            acct.updated_at = _now()
            s.commit()
    except Exception as exc:  # noqa: BLE001 - re-raised as a typed failure
        log.warning(f"db: save_ebay_account failed: {exc}")
        raise StorageUnavailable(
            "Couldn't save your eBay connection just now.") from exc


def save_ebay_account_best_effort(user_id: str, **fields) -> bool:
    """save_ebay_account for writes that may be lost without harming anyone.

    Returns True when the write committed (or there is no database to write
    to) and False when it failed. Use ONLY where the value can be recomputed
    or re-fetched — a cached ship-from ZIP, a remembered inventory-location
    key. Anything the seller is told about must use the strict command.
    """
    try:
        save_ebay_account(user_id, **fields)
        return True
    except StorageUnavailable:
        return False


def get_ebay_account(user_id: str) -> Optional[dict]:
    try:
        eng = _get_engine()
        if eng is None:
            return None
        with Session(eng) as s:
            a = s.get(EbayAccount, user_id)
            if not a:
                return None
            out = {f: getattr(a, f) for f in _EBAY_FIELDS}
            # Rows written before backend/crypto.py existed hold plaintext and
            # come back unchanged; they re-encrypt the next time anything
            # saves them. Callers only ever see the plaintext, so the token
            # cache in ebay_provider keys on the same value as before.
            out["refresh_token"] = crypto.decrypt(out.get("refresh_token") or "")
            return out
    except Exception as exc:  # noqa: BLE001 - reported, never swallowed
        # Same rule as get_marketplace_account above, and the same harm: None
        # is "eBay is not connected", which turns a live publish into a dry
        # run reported as ok.
        log.warning(f"db: get_ebay_account failed: {exc}")
        raise StorageUnavailable(
            "We couldn't check your eBay connection just now. Try again in a "
            "moment.") from exc


def record_deletion_notice(notification_id: str, ebay_user_id: str,
                           payload_digest: str) -> str:
    """Durably accept one deletion notice. Returns "new" or "duplicate".

    Raises StorageUnavailable if it could not be written. The endpoint MUST
    let that reach eBay as a non-2xx: acknowledging a notice we did not
    record means eBay stops resending and the erasure silently never happens.
    """
    try:
        eng = _get_engine()
        if eng is None:
            raise StorageUnavailable("no database configured for deletion notices")
        with Session(eng) as s:
            if s.get(DeletionNotice, notification_id) is not None:
                return "duplicate"
            s.add(DeletionNotice(
                notification_id=notification_id, ebay_user_id=ebay_user_id,
                payload_digest=payload_digest, state="pending",
                received_at=_now()))
            try:
                s.commit()
            except IntegrityError:
                # Two deliveries raced. The row exists either way, which is
                # exactly what idempotent means here.
                s.rollback()
                return "duplicate"
            return "new"
    except StorageUnavailable:
        raise
    except Exception as exc:  # noqa: BLE001 - re-raised as a typed failure
        log.warning(f"db: record_deletion_notice failed: {exc}")
        raise StorageUnavailable("could not record the deletion notice") from exc


def finish_deletion_notice(notification_id: str, state: str,
                           last_error: str = "") -> None:
    """Mark a notice done / no_match / failed. Best-effort by design: the
    purge has already run, and losing the bookkeeping must not undo it."""
    try:
        eng = _get_engine()
        if eng is None:
            return
        with Session(eng) as s:
            row = s.get(DeletionNotice, notification_id)
            if row is None:
                return
            row.state = state
            row.attempts = (row.attempts or 0) + 1
            row.last_error = (last_error or "")[:255]
            finished = state in ("done", "no_match")
            row.completed_at = _now() if finished else None
            if finished:
                # The notice is about a person who asked eBay to forget
                # them. Carried out, the record that it happened keeps its
                # digest and loses their id; a failed one keeps it, because
                # the retry has to know whose data to look for.
                row.ebay_user_id = ""
            # A notice still owed waits before its next try, like a purge.
            row.next_attempt_at = (None if finished else
                                   _now() + erasure_retry_delay(row.attempts))
            s.commit()
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: finish_deletion_notice failed: {exc}")


def pending_deletion_notices(limit: int = 100, *, due: bool = False,
                             stuck_first: bool = False) -> list[dict]:
    """Notices accepted but not yet completed — what a restart has to pick
    back up, and what an operator alert should be counting.

    Least-tried first, then oldest, for the reason pending_media_purges
    gives; `due` and `stuck_first` mean what they mean there."""
    try:
        eng = _get_engine()
        if eng is None:
            return []
        with Session(eng) as s:
            q = (select(DeletionNotice)
                 .where(DeletionNotice.state.in_(("pending", "failed"))))
            if due:
                q = q.where(or_(DeletionNotice.next_attempt_at.is_(None),
                                DeletionNotice.next_attempt_at <= _now()))
            tries = (DeletionNotice.attempts.desc() if stuck_first
                     else DeletionNotice.attempts.asc())
            rows = s.execute(
                q.order_by(tries, DeletionNotice.received_at.asc(),
                           DeletionNotice.notification_id.asc())
                .limit(limit)).scalars().all()
            return [{"notification_id": r.notification_id,
                     "ebay_user_id": r.ebay_user_id,
                     "state": r.state, "attempts": r.attempts,
                     "last_error": r.last_error,
                     "received_at": _iso_utc(r.received_at),
                     "next_attempt_at": _iso_utc(r.next_attempt_at)}
                    for r in rows]
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: pending_deletion_notices failed: {exc}")
        return []


def find_users_by_ebay_user_id(ebay_user_id: str):
    """Our user ids connected to this eBay account, or UNAVAILABLE.

    A LIST, not one id: the same eBay account can legitimately be connected
    by more than one of our users, and a deletion notice has to reach all of
    them. An empty list means "connected by nobody"; UNAVAILABLE means the
    question could not be answered.

    That distinction is the whole point. An account-deletion notice must not
    be acknowledged as handled when the lookup failed — eBay would stop
    resending, and the erasure it asked for would never happen with nothing
    recording that it was missed.
    """
    ebay_user_id = (ebay_user_id or "").strip()
    if not ebay_user_id:
        return []
    try:
        eng = _get_engine()
        if eng is None:
            return []
        with Session(eng) as s:
            rows = s.execute(
                select(EbayAccount.user_id)
                .where(EbayAccount.ebay_user_id == ebay_user_id)).all()
            return [r[0] for r in rows]
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: find_users_by_ebay_user_id failed: {exc}")
        return UNAVAILABLE


def _json_text(column, key: str):
    """`column ->> key` as a comparable string, in whichever dialect is in use.

    Postgres renders this as ->> and SQLite as JSON_EXTRACT; both yield NULL
    for an absent key, so `!= ''` drops missing and blank alike.

    Only safe to compare as text for a field the Listing model types as `str`
    — which both fields the ownership conditions below read are
    (models.Listing.ebay_account and .ebay_listing_id, defaulting to ""), and
    every write goes through the model. For a field that could hold a number
    or a bool, `->>` would render it as "0"/"false" and a text comparison
    would disagree with Python's truth test.
    """
    return column[key].as_string()


# The eBay-ownership conditions the banner counts, the stamp writes and the
# unlink pass reads. Built in one place so the count a seller is shown and the
# rows an action then touches cannot drift apart.

def _no_ebay_owner():
    """No owning eBay account recorded: the label is absent or blank."""
    account_col = _json_text(ListingRecord.data, "ebay_account")
    return or_(account_col.is_(None), account_col == "")


def _other_ebay_owner(account: str, account_id: str = ""):
    """Labelled with some eBay account other than `account`. An absent label
    is NULL, which neither comparison admits, so it is not "other".

    `account_id` is the connected account's immutable eBay user id. A record
    stamped with that same id is this seller's under any name: a renamed
    handle left the seller's own sold and ended records (which eBay no longer
    lists, so no import renames them) counted as another account's -- and
    "release" unlinked them. The same rule ebay_account.releasable applies."""
    account_col = _json_text(ListingRecord.data, "ebay_account")
    other = and_(account_col != "", account_col != account)
    if not account_id:
        return other
    id_col = _json_text(ListingRecord.data, "ebay_account_id")
    return and_(other, or_(id_col.is_(None), id_col == "",
                           id_col != account_id))


def _unowned_ebay_record():
    """Carries an eBay item id but no owning account."""
    item_col = _json_text(ListingRecord.data, "ebay_listing_id")
    return and_(_no_ebay_owner(), item_col != "")


def stamp_ebay_account(user_id: str, account: str) -> int:
    """Label every eBay-linked record that has no owning account yet.

    Called the moment a DIFFERENT eBay account connects: until then a record's
    owner was simply "whoever was connected", which is unrecoverable once the
    connection changes. Records already labelled are left alone, and records
    with no eBay item id (plain local drafts) are not eBay-scoped at all.
    Returns how many rows were labelled. Never raises.
    """
    account = (account or "").strip()
    if not account:
        return 0
    try:
        eng = _get_engine()
        if eng is None:
            return 0
        stamped = 0
        with Session(eng) as s:
            # Select the rows this can actually stamp, not the whole store.
            # These are the two conditions the loop used to re-check in Python
            # after dragging every listing's JSON blob across the wire — a
            # mirrored store is thousands of them, and on the common case (a
            # reconnect where everything is already labelled) every single one
            # was fetched only to be skipped.
            rows = s.execute(
                select(ListingRecord)
                .where(ListingRecord.user_id == user_id)
                .where(_unowned_ebay_record())
            ).scalars().all()
            for rec in rows:
                data = dict(rec.data or {})
                # Still re-checked here: the SQL narrows the read, but a
                # non-string value in either field (a number, a nested object)
                # can satisfy the predicate without satisfying this rule.
                if data.get("ebay_account") or not data.get("ebay_listing_id"):
                    continue
                data["ebay_account"] = account
                rec.data = data  # a new dict is what marks the JSON column dirty
                stamped += 1
            if stamped:
                s.commit()
        return stamped
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: stamp_ebay_account failed: {exc}")
        return 0


def count_foreign_listings(user_id: str, account: str,
                           account_id: str = "") -> int:
    """How many of this user's eBay-linked records belong to some OTHER eBay
    account than `account` — what the UI needs to explain why a just-connected
    store looks like it still holds the previous one's items."""
    account = (account or "").strip()
    try:
        eng = _get_engine()
        if eng is None:
            return 0
        with Session(eng) as s:
            # Counted in the database, not in Python. This runs on
            # /api/ebay/status, which the app calls on every boot, and the
            # Python version fetched every listing's whole JSON blob — a
            # mirrored store is megabytes of it, over a cross-region link,
            # to produce one integer nothing else in the response needs.
            return int(s.execute(
                select(func.count())
                .select_from(ListingRecord)
                .where(ListingRecord.user_id == user_id)
                .where(_other_ebay_owner(account, (account_id or "").strip()))
            ).scalar_one() or 0)
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: count_foreign_listings failed: {exc}")
        return 0


def ebay_scope_tally(scopes) -> Optional[dict]:
    """How many connected eBay accounts there are, and how many of them were
    connected asking for every one of `scopes`: the sellers who have
    reconnected for the newer APIs (PB-13), for the admin diagnostics.
    Counts only. None when it can't be read."""
    wanted = frozenset(scopes or ())
    try:
        eng = _get_engine()
        if eng is None:
            return None
        with Session(eng) as s:
            rows = s.execute(
                select(EbayAccount.granted_scopes)
                .where(EbayAccount.refresh_token != "")
            ).scalars().all()
        have_all = sum(1 for granted in rows
                       if wanted <= frozenset(str(x) for x in granted or () if x))
        return {"connected": len(rows), "with_scopes": have_all}
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: ebay_scope_tally failed: {exc}")
        return None


def count_unowned_ebay_listings(user_id: str) -> int:
    """eBay-linked records with NO owner recorded at all.

    These predate ownership stamping (imports began labelling in #176, and
    app publishes only started stamping alongside this helper), so after an
    UNDETECTED account switch they are the previous account's listings with
    nothing marking them so — invisible to count_foreign_listings, which
    requires a non-empty label, and skipped by the release endpoint's default
    pass. The UI needs this number to offer the seller the explicit way out.
    """
    try:
        eng = _get_engine()
        if eng is None:
            return 0
        with Session(eng) as s:
            return int(s.execute(
                select(func.count())
                .select_from(ListingRecord)
                .where(ListingRecord.user_id == user_id)
                .where(_unowned_ebay_record())
            ).scalar_one() or 0)
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: count_unowned_ebay_listings failed: {exc}")
        return 0


def disconnect_ebay_account(user_id: str) -> bool:
    """Disconnect the live link (clear the refresh token) but KEEP the saved
    policy/location preferences and which account they belonged to, so
    reconnecting the SAME account restores them instead of reverting to
    auto-picked defaults (e.g. eBay Standard Envelope). Never raises.

    Returns whether the link is gone, on the same reasoning as
    disconnect_marketplace_account below: a disconnect the seller is told
    succeeded, and which did not, leaves them stuck with no way to tell.
    """
    try:
        eng = _get_engine()
        if eng is None:
            return True          # nothing stored, so nothing connected
        with Session(eng) as s:
            acct = s.get(EbayAccount, user_id)
            if acct is None:
                return True
            acct.refresh_token = ""  # 'connected' checks this; prefs stay
            # The scopes went with the grant; the next connect records its own.
            acct.granted_scopes = None
            acct.updated_at = _now()
            s.commit()
        return True
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: disconnect_ebay_account failed: {exc}")
        return False


# --- eBay sale events (markdowns) -------------------------------------------
# The mirror services/sale_events keeps of the seller's eBay sales. Reads are
# best-effort unless `strict` (the Sales screen says "couldn't check" rather
# than "no sales" off a read that fell over); writes RAISE, because a sale
# made on eBay and not recorded here is a sale the seller cannot see to end.

_SALE_EVENT_FIELDS = ("ebay_account", "name", "percent_off", "start_at",
                      "end_at", "status", "source", "read_only_reason",
                      "item_ids", "synced_at")


def _iso(value: Optional[_dt.datetime]) -> str:
    if value is None:
        return ""
    if value.tzinfo is None:      # SQLite hands back naive datetimes
        value = value.replace(tzinfo=_dt.timezone.utc)
    return value.isoformat(timespec="seconds")


def _sale_event_to_dict(r: SaleEvent) -> dict:
    return {
        "id": r.id, "user_id": r.user_id, "ebay_account": r.ebay_account or "",
        "ebay_promotion_id": r.ebay_promotion_id, "name": r.name or "",
        "percent_off": r.percent_off, "start_at": _iso(r.start_at),
        "end_at": _iso(r.end_at), "status": r.status or "",
        "source": r.source or "ebay",
        "read_only_reason": r.read_only_reason or "",
        "item_ids": list(r.item_ids) if isinstance(r.item_ids, list) else None,
        "created_at": _iso(r.created_at), "updated_at": _iso(r.updated_at),
        "synced_at": _iso(r.synced_at),
    }


def list_sale_events(user_id: str, strict: bool = False) -> list[dict]:
    """The seller's recorded sale events, latest end first."""
    eng = _get_engine()
    if eng is None:
        return []
    try:
        with Session(eng) as s:
            rows = s.execute(
                select(SaleEvent).where(SaleEvent.user_id == user_id)
                .order_by(SaleEvent.end_at.desc(), SaleEvent.id)
            ).scalars().all()
            return [_sale_event_to_dict(r) for r in rows]
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: list_sale_events failed: {exc}")
        if strict:
            raise StorageUnavailable(
                "We couldn’t load your sales just now. Try again in a "
                "moment.") from exc
        return []


def get_sale_event(user_id: str, event_id: str) -> Optional[dict]:
    """One of THIS seller's sale events by our id, or None. RAISES on a read
    failure: every caller is about to change the sale on eBay."""
    eng = _get_engine()
    if eng is None:
        return None
    try:
        with Session(eng) as s:
            r = s.get(SaleEvent, event_id)
            if r is None or r.user_id != user_id:
                return None
            return _sale_event_to_dict(r)
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: get_sale_event failed: {exc}")
        raise StorageUnavailable(
            "We couldn’t load that sale just now. Try again in a moment.") from exc


def upsert_sale_event(user_id: str, ebay_promotion_id: str, **fields) -> Optional[dict]:
    """Create or update the row for one eBay promotion; returns it.

    Keyed on (seller, eBay's promotion id), so a pull that sees the same sale
    twice updates one row. A row created here keeps its `source` ("app")
    whatever a later pull says — Seller Hub does not know who made it.
    RAISES StorageUnavailable on a write failure."""
    eng = _get_engine()
    if eng is None:
        return None
    pid = str(ebay_promotion_id or "").strip()
    if not pid:
        raise ValueError("A sale event needs eBay's promotion id.")
    try:
        with Session(eng) as s:
            r = s.execute(
                select(SaleEvent).where(SaleEvent.user_id == user_id,
                                        SaleEvent.ebay_promotion_id == pid)
            ).scalars().first()
            now = _now()
            if r is None:
                r = SaleEvent(id=f"se_{_uuid.uuid4().hex[:20]}", user_id=user_id,
                              ebay_promotion_id=pid, created_at=now,
                              source=fields.get("source") or "ebay")
                s.add(r)
            for key in _SALE_EVENT_FIELDS:
                if key not in fields:
                    continue
                if key == "source" and r.source == "app":
                    continue
                setattr(r, key, fields[key])
            r.updated_at = now
            s.commit()
            return _sale_event_to_dict(r)
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: upsert_sale_event failed: {exc}")
        raise StorageUnavailable(
            "We couldn’t record that sale just now. It may be on eBay — "
            "refresh Sales in a moment.") from exc


def delete_sale_event(user_id: str, event_id: str) -> bool:
    """Forget one sale (eBay deleted it). RAISES on a write failure."""
    eng = _get_engine()
    if eng is None:
        return False
    try:
        with Session(eng) as s:
            n = s.execute(delete(SaleEvent).where(
                SaleEvent.user_id == user_id, SaleEvent.id == event_id)).rowcount
            s.commit()
            return bool(n)
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: delete_sale_event failed: {exc}")
        raise StorageUnavailable(
            "We couldn’t update your sales just now.") from exc


def delete_sale_events_except(user_id: str, ebay_account: str,
                              keep_promotion_ids: Sequence[str],
                              *, ended_before: Optional[_dt.datetime] = None) -> int:
    """Drop this account's rows for promotions eBay no longer has (deleted in
    Seller Hub), and — when `ended_before` is given — rows whose sale ended
    before then. Rows recorded under a DIFFERENT eBay account are left alone:
    they are not this pull's to judge. Returns how many went."""
    eng = _get_engine()
    if eng is None:
        return 0
    keep = [str(p) for p in keep_promotion_ids]
    try:
        with Session(eng) as s:
            gone = (SaleEvent.ebay_promotion_id.notin_(keep) if keep
                    else SaleEvent.ebay_promotion_id.isnot(None))
            if ended_before is not None:
                gone = or_(gone, and_(SaleEvent.end_at.isnot(None),
                                      SaleEvent.end_at < ended_before))
            n = s.execute(delete(SaleEvent).where(
                SaleEvent.user_id == user_id,
                SaleEvent.ebay_account == (ebay_account or ""),
                gone)).rowcount
            s.commit()
            return int(n or 0)
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: delete_sale_events_except failed: {exc}")
        raise StorageUnavailable(
            "We couldn’t update your sales just now.") from exc


def clear_sale_events(user_id: str) -> bool:
    """Forget every sale recorded for this seller — on disconnecting eBay,
    whose sales they were. Best-effort: the next pull would correct it."""
    eng = _get_engine()
    if eng is None:
        return True
    try:
        with Session(eng) as s:
            s.execute(delete(SaleEvent).where(SaleEvent.user_id == user_id))
            s.commit()
        return True
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: clear_sale_events failed: {exc}")
        return False


# --- marketplace accounts (everything except eBay) -------------------------

_MARKETPLACE_FIELDS = ("refresh_token", "external_username", "external_id",
                       "settings")


def save_marketplace_account(user_id: str, marketplace: str, **fields) -> bool:
    """Create/update a user's connection to one marketplace. Never raises;
    returns whether the write actually landed. `settings` keys MERGE into the
    stored JSON (a reconnect refreshing the shop id must not wipe the user's
    saved shipping/return defaults).

    The return value matters for ROTATING refresh tokens (Etsy invalidates the
    old one the moment it issues a new one): a caller that cannot tell a
    swallowed failure from a success will happily carry on with an access
    token whose refresh token was never stored, and the connection dies
    silently an hour later. db.upsert_listing reports for the same reason.
    """
    try:
        eng = _get_engine()
        if eng is None:
            # False, not a bare return: this function's whole contract is
            # "did the write land", and nowhere to write is a no. Both are
            # falsy, so callers reading it as a failure were already right --
            # but the next one to write `is False` would quietly not be.
            return False
        with Session(eng) as s:
            acct = s.get(MarketplaceAccount, (user_id, marketplace))
            if acct is None:
                acct = MarketplaceAccount(user_id=user_id, marketplace=marketplace)
                s.add(acct)
            for key in _MARKETPLACE_FIELDS:
                if key in fields and fields[key] is not None:
                    if key == "settings":
                        acct.settings = {**(acct.settings or {}), **fields[key]}
                    elif key == "refresh_token":
                        acct.refresh_token = crypto.encrypt(fields[key])
                    else:
                        setattr(acct, key, fields[key])
            acct.updated_at = _now()
            s.commit()
        return True
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: save_marketplace_account failed: {exc}")
        return False


def get_marketplace_account(user_id: str, marketplace: str) -> Optional[dict]:
    try:
        eng = _get_engine()
        if eng is None:
            return None
        with Session(eng) as s:
            a = s.get(MarketplaceAccount, (user_id, marketplace))
            if not a:
                return None
            out = {f: getattr(a, f) for f in _MARKETPLACE_FIELDS}
            out["settings"] = out.get("settings") or {}
            out["refresh_token"] = crypto.decrypt(out.get("refresh_token") or "")
            return out
    except Exception as exc:  # noqa: BLE001 - reported, never swallowed
        # Not None. None here means "this seller has not connected this
        # marketplace", and the publish path acts on it: `creds_for` returns
        # None, `publish` takes its dry-run branch, and the seller who pressed
        # Publish is handed ok=True with nothing listed. The provider's own
        # comment already names that outcome for a failed token SAVE; the read
        # underneath it had the same hole.
        log.warning(f"db: get_marketplace_account failed: {exc}")
        raise StorageUnavailable(
            "We couldn't check your marketplace connection just now. Try "
            "again in a moment.") from exc


def disconnect_marketplace_account(user_id: str, marketplace: str) -> bool:
    """Clear the live link but keep settings, mirroring the eBay behavior:
    reconnecting the same account restores its saved defaults. Never raises.

    Returns whether the link is GONE — the same reasoning
    save_marketplace_account spells out, applied to the other direction. A
    swallowed failure here used to be indistinguishable from success: the
    route answered ok, the card said "disconnected", and the next reload
    showed the connection still there with nothing to explain it. A seller
    who cannot disconnect and cannot reconnect is stuck, and being told the
    reset worked is what keeps them pressing the same button.

    No row is True, not False: there is nothing to disconnect and nothing
    left connected, which is the state the caller asked for. Only a write
    that did not land, or a database that could not be reached, is False.
    """
    try:
        eng = _get_engine()
        if eng is None:
            # No database configured: nothing is stored, so nothing is
            # connected. Consistent with the read side, which reports the
            # same deployment as having no account rather than failing.
            return True
        with Session(eng) as s:
            acct = s.get(MarketplaceAccount, (user_id, marketplace))
            if acct is None:
                return True
            acct.refresh_token = ""  # 'connected' checks this; settings stay
            acct.updated_at = _now()
            s.commit()
        return True
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: disconnect_marketplace_account failed: {exc}")
        return False


def get_listing(listing_id: str) -> Optional[dict]:
    """The listing record, or None when there is genuinely no such row.
    RAISES on a read failure.

    It used to collapse the two, and ten route handlers turned the result
    into `404 "Listing not found"` -- a claim about the seller's account made
    on the strength of not being able to ask. `deps.assert_session_owner` had
    already reasoned this through for the ownership guard and refuses with a
    503; this is the same reasoning, in the one place all of them read.

    A listing that really is missing still answers None and still 404s: a 503
    for every unknown id would hide a genuinely bad link behind "try again in
    a moment".

    Callers that would rather have a blank than a refusal -- shaping a draft,
    picking a sticky status -- call get_listing_best_effort, so the tolerance
    is visible where it is chosen.
    """
    res = get_listing_strict(listing_id)
    if res is UNAVAILABLE:
        raise StorageUnavailable(
            "We couldn’t look up that listing just now — it hasn’t gone "
            "anywhere. Try again in a moment.")
    return res


def get_listing_best_effort(listing_id: str) -> Optional[dict]:
    """get_listing, but an unreadable store answers None.

    Only where a missing record degrades the answer rather than making a
    claim: deciding whether to write a stub draft, and choosing the status a
    re-save keeps.
    """
    res = get_listing_strict(listing_id)
    return None if res is UNAVAILABLE else res


# Sentinel telling "the read could not be performed" apart from "no such
# listing" — the same trick as EMAIL_TAKEN above. get_listing collapses the
# two into None, which is right for the callers that just want the record but
# wrong for a security check: an ownership guard that reads None as "unowned"
# stops guarding the moment the database hiccups.
UNAVAILABLE = object()


def get_listing_strict(listing_id: str):
    """The listing record, None when there is genuinely no such row, or
    UNAVAILABLE when a database is configured but the read failed."""
    try:
        eng = _get_engine()
        if eng is None:
            return None  # no DB configured at all — nothing is owned
        with Session(eng) as s:
            rec = s.get(ListingRecord, listing_id)
            return _record_to_dict(rec) if rec else None
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: get_listing failed: {exc}")
        return UNAVAILABLE


def touch_listing(listing_id: str) -> Optional[str]:
    """Bump updated_at (no other changes) so list thumbnails — versioned by
    updated_at — refetch after an image-only edit like rotate. Returns the
    new updated_at (ISO) when a row was touched, so a caller can hand the
    client the exact version to show without reloading the whole list.
    Never raises."""
    try:
        eng = _get_engine()
        if eng is None:
            return None
        with Session(eng) as s:
            rec = s.get(ListingRecord, listing_id)
            if rec is not None:
                rec.updated_at = _now()
                stamp = rec.updated_at.isoformat()
                s.commit()
                return stamp
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: touch_listing failed: {exc}")
    return None


def delete_listing(listing_id: str, user_id: Optional[str] = None) -> bool:
    """Delete a listing row; returns True if a row was removed. RAISES on a
    write failure.

    Ownership-checked: a listing owned by an account can only be deleted by
    that owner. `False` means exactly one thing now -- no such row, or not
    yours -- because the route turns it into `404 "Listing not found"`, and
    an unreachable database answering that tells a seller their listing is
    gone at the moment they are trying to delete it. Callers that would
    rather skip than fail (the merge, the bulk delete, which both report what
    they could not remove) catch it at the call site, where the tolerance is
    visible.
    """
    eng = _get_engine()
    if eng is None:
        return False
    try:
        with Session(eng) as s:
            rec = s.get(ListingRecord, listing_id)
            if rec is None:
                return False
            # An owned record is NEVER deletable anonymously: session ids leak
            # via public /media image URLs on live eBay listings, so requiring
            # a user match only when the caller is logged in would let anyone
            # delete any listing (architect finding #2).
            if rec.user_id and rec.user_id != user_id:
                return False
            s.delete(rec)
            # In the same transaction: a photo of a listing that no longer
            # exists must never be waiting for a device to cut it.
            s.execute(delete(CutoutPhoto)
                      .where(CutoutPhoto.session_id == listing_id))
            s.commit()
            return True
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: delete_listing failed: {exc}")
        raise StorageUnavailable(
            "We couldn’t delete that listing just now — nothing was removed. "
            "Try again in a moment.") from exc


# --- AI tokens (monetization) ----------------------------------------------
# The billing invariant lives here: every balance change happens inside one
# transaction holding a row lock on the account, paired with a ledger entry.
# Unlike the rest of this module these functions return None on DB error
# (rather than pretending success) so the caller can decide fail-open vs
# fail-closed — see services/tokens.py.

def _token_account(s: Session, user_id: str,
                   period: Optional[str] = None) -> TokenAccount:
    """Fetch-or-create the account row, locked. Only spends pass `period`,
    lazily rolling the monthly free allowance forward; credits and refunds
    pass None and must NOT touch the period — crediting a pack (or refunding
    an old spend) is not permission to reset this month's free usage."""
    acct = s.get(TokenAccount, user_id, with_for_update=True)
    if acct is None:
        # FOR UPDATE cannot lock a row that does not exist, so two concurrent
        # first-ever spends by the same account both see None and both INSERT.
        # The loser's flush raises IntegrityError, which token_spend's blanket
        # handler turns into "DB unavailable" — and that path deliberately
        # FAILS OPEN, handing out un-metered AI. A double-tap on a new
        # account's first draft should not be a free-AI coupon: catch the race
        # here and re-read, where the lock is now real.
        acct = TokenAccount(user_id=user_id, purchased=0, free_used=0,
                            free_period=period or "", updated_at=_now())
        s.add(acct)
        try:
            s.flush()
        except IntegrityError:
            s.rollback()
            acct = s.get(TokenAccount, user_id, with_for_update=True)
            if acct is None:  # not the race after all — let the caller see it
                raise
    if period is not None and acct.free_period != period:
        acct.free_period = period
        acct.free_used = 0
    return acct


# --- Background removal usage ---------------------------------------------
# Same shape as the token functions above: one row, locked, inside one
# transaction, and None on a database error so services/bg_removal decides
# what a failure means.

def _bg_usage_row(s: Session, user_id: str, period: str) -> BgRemovalUsage:
    """Fetch-or-create this seller's row for `period`, locked. The insert race
    is caught and re-read for the same reason _token_account catches it."""
    row = s.get(BgRemovalUsage, (user_id, period), with_for_update=True)
    if row is None:
        row = BgRemovalUsage(user_id=user_id, period=period, photos=0,
                             updated_at=_now())
        s.add(row)
        try:
            s.flush()
        except IntegrityError:
            s.rollback()
            row = s.get(BgRemovalUsage, (user_id, period), with_for_update=True)
            if row is None:
                raise
    return row


def bg_usage(user_id: str, period: str) -> Optional[int]:
    """Photos cut out for this seller in `period`; 0 with no database, None
    when the read failed."""
    try:
        eng = _get_engine()
        if eng is None:
            return 0
        with Session(eng) as s:
            row = s.get(BgRemovalUsage, (user_id, period))
            return int(row.photos) if row else 0
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: bg_usage failed: {exc}")
        return None


def bg_reserve(user_id: str, period: str, photos: int,
               limit: int) -> Optional[dict]:
    """Count `photos` against this month's allowance, atomically.

    {"ok": True, "used": n} when they fit (limit 0 means no cap), {"ok":
    False, "used": n} when they would go past `limit` -- nothing is counted
    then -- and None on a database error.
    """
    if photos <= 0:
        return {"ok": True, "used": bg_usage(user_id, period) or 0}
    try:
        eng = _get_engine()
        if eng is None:
            return {"ok": True, "used": 0}
        with Session(eng) as s:
            row = _bg_usage_row(s, user_id, period)
            if limit and row.photos + photos > limit:
                s.commit()
                return {"ok": False, "used": int(row.photos)}
            row.photos += photos
            row.updated_at = _now()
            s.commit()
            return {"ok": True, "used": int(row.photos)}
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: bg_reserve failed: {exc}")
        return None


def bg_release(user_id: str, period: str, photos: int) -> bool:
    """Give back `photos` reserved in `period` that were never cut out. Never
    takes the count below zero."""
    if photos <= 0:
        return True
    try:
        eng = _get_engine()
        if eng is None:
            return True
        with Session(eng) as s:
            row = s.get(BgRemovalUsage, (user_id, period), with_for_update=True)
            if row is None:
                return True
            row.photos = max(0, row.photos - photos)
            row.updated_at = _now()
            s.commit()
            return True
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: bg_release failed: {exc}")
        return False


# --- On-device cutouts ---------------------------------------------------------
# The queue of photos waiting for the seller's device (CutoutPhoto) and the
# app-wide count per engine (CutoutUsage). Best-effort like the rest of this
# module's bookkeeping: a write that fails is logged and answered False/None,
# and the photo it was about stays as shot -- never lost.

CUTOUT_STATES = ("pending", "done", "skipped", "failed")
# Listing states whose photos the queue may still change. A live listing's
# photos are already on the marketplace; changing them under it is the
# seller's call in the studio, never a background job's.
CUTOUT_LISTING_STATES = ("draft", "unlisted")


def cutout_mark(rows: Sequence[dict], user_id: Optional[str]) -> bool:
    """Write `rows` ({session_id, name, kind}) as pending, replacing any row
    for the same photo. True when written (or there is no database)."""
    if not rows:
        return True
    try:
        eng = _get_engine()
        if eng is None:
            return True
        now = _now()
        with Session(eng) as s:
            for r in rows:
                key = (str(r["session_id"]), str(r["name"]))
                row = s.get(CutoutPhoto, key)
                if row is None:
                    row = CutoutPhoto(session_id=key[0], name=key[1],
                                      created_at=now)
                    s.add(row)
                row.user_id = user_id
                row.kind = "art" if r.get("kind") == "art" else "item"
                row.state = "pending"
                row.provider = row.platform = row.error = ""
                row.working_sha = ""
                row.updated_at = now
            s.commit()
        return True
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: cutout_mark failed: {exc}")
        return False


def cutout_get(session_id: str, name: str) -> Optional[dict]:
    try:
        eng = _get_engine()
        if eng is None:
            return None
        with Session(eng) as s:
            row = s.get(CutoutPhoto, (session_id, name))
            return _cutout_dict(row) if row else None
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: cutout_get failed: {exc}")
        return None


def _cutout_dict(row: CutoutPhoto) -> dict:
    return {"session_id": row.session_id, "name": row.name,
            "user_id": row.user_id, "kind": row.kind, "state": row.state,
            "provider": row.provider, "platform": row.platform,
            "error": row.error, "working_sha": row.working_sha,
            "updated_at": row.updated_at.isoformat() if row.updated_at else None}


def cutout_pending(user_id: str, limit: int = 500) -> Optional[list[dict]]:
    """This seller's photos still waiting for their device, oldest first --
    only those of listings that still exist and are not live. None on a
    database error."""
    try:
        eng = _get_engine()
        if eng is None:
            return []
        with Session(eng) as s:
            rows = s.execute(
                select(CutoutPhoto, ListingRecord.status)
                .join(ListingRecord, ListingRecord.id == CutoutPhoto.session_id)
                .where(CutoutPhoto.user_id == user_id,
                       CutoutPhoto.state == "pending",
                       ListingRecord.status.in_(CUTOUT_LISTING_STATES))
                .order_by(CutoutPhoto.created_at, CutoutPhoto.session_id,
                          CutoutPhoto.name)
                .limit(max(1, min(limit, 2000)))
            ).all()
            return [_cutout_dict(r[0]) for r in rows]
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: cutout_pending failed: {exc}")
        return None


def cutout_set(session_id: str, name: str, state: str, *,
               provider: str = "", platform: str = "", error: str = "",
               working_sha: str = "") -> bool:
    """Move one photo's row to `state`. A photo with no row is left alone
    (False): there was nothing pending for it."""
    if state not in CUTOUT_STATES:
        raise ValueError(f"unknown cutout state {state!r}")
    try:
        eng = _get_engine()
        if eng is None:
            return False
        with Session(eng) as s:
            row = s.get(CutoutPhoto, (session_id, name), with_for_update=True)
            if row is None:
                return False
            row.state = state
            row.provider = (provider or "")[:32]
            row.platform = (platform or "")[:16]
            row.error = (error or "")[:255]
            row.working_sha = (working_sha or "")[:64]
            row.updated_at = _now()
            s.commit()
            return True
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: cutout_set failed: {exc}")
        return False


def cutout_retire(session_id: str, name: str, why: str) -> bool:
    """A PENDING photo the seller changed themselves (an edit, a restore):
    their edit wins, so the device must not cut over it. Rows in any other
    state are history and are left as they are."""
    try:
        eng = _get_engine()
        if eng is None:
            return False
        with Session(eng) as s:
            row = s.get(CutoutPhoto, (session_id, name), with_for_update=True)
            if row is None or row.state != "pending":
                return False
            row.state = "skipped"
            row.error = (why or "")[:255]
            row.updated_at = _now()
            s.commit()
            return True
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: cutout_retire failed: {exc}")
        return False


def cutout_copy(src_session: str, dst_session: str,
                mapping: dict[str, str], user_id: Optional[str]) -> bool:
    """Copy the rows of `mapping`'s photos from one session to another under
    their new names -- the bulk split. Idempotent: a row already there is
    overwritten with the source's, so a split retried after a restart lands
    the same rows."""
    if not mapping:
        return True
    try:
        eng = _get_engine()
        if eng is None:
            return True
        now = _now()
        with Session(eng) as s:
            src = {r.name: r for r in s.execute(
                select(CutoutPhoto).where(
                    CutoutPhoto.session_id == src_session,
                    CutoutPhoto.name.in_(list(mapping)))).scalars()}
            for old, new in mapping.items():
                row = src.get(old)
                if row is None:
                    continue
                dst = s.get(CutoutPhoto, (dst_session, new))
                if dst is None:
                    dst = CutoutPhoto(session_id=dst_session, name=new,
                                      created_at=row.created_at or now)
                    s.add(dst)
                dst.user_id = user_id if user_id is not None else row.user_id
                for col in ("kind", "state", "provider", "platform", "error",
                            "working_sha"):
                    setattr(dst, col, getattr(row, col))
                dst.updated_at = now
            s.commit()
        return True
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: cutout_copy failed: {exc}")
        return False


def cutout_forget(session_id: str, names: Optional[Sequence[str]] = None) -> bool:
    """Drop a session's rows -- or just `names`' -- (photos deleted, a
    staging pile purged)."""
    try:
        eng = _get_engine()
        if eng is None:
            return True
        with Session(eng) as s:
            q = delete(CutoutPhoto).where(CutoutPhoto.session_id == session_id)
            if names is not None:
                q = q.where(CutoutPhoto.name.in_(list(names)))
            s.execute(q)
            s.commit()
        return True
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: cutout_forget failed: {exc}")
        return False


def cutout_prune_orphans(older_than_seconds: int = 7 * 86400) -> int:
    """Delete rows with no listing behind them any more (a staging pile that
    was purged, a session never saved) once they are old enough that no batch
    can still be about to split them. Returns how many went."""
    try:
        eng = _get_engine()
        if eng is None:
            return 0
        cutoff = _now() - _dt.timedelta(seconds=older_than_seconds)
        with Session(eng) as s:
            listed = select(ListingRecord.id)
            res = s.execute(delete(CutoutPhoto).where(
                CutoutPhoto.updated_at < cutoff,
                CutoutPhoto.session_id.not_in(listed)))
            s.commit()
            return int(res.rowcount or 0)
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: cutout_prune_orphans failed: {exc}")
        return 0


def cutout_usage_add(period: str, provider: str, platform: str,
                     photos: int, cap: Optional[int] = None) -> Optional[dict]:
    """Count `photos` for one engine on one platform this month, atomically.

    With `cap`, that row may not pass it: {"ok": False, "used": n} and
    nothing counted when it would. The cap is per ROW, which for Photoroom
    -- always called by the server, platform "server" -- is the whole app's
    month, serialised by the row lock. A negative `photos` gives back (never
    below zero). None on a database error."""
    key = (period, (provider or "")[:32], (platform or "")[:16])
    try:
        eng = _get_engine()
        if eng is None:
            return {"ok": True, "used": 0}
        with Session(eng) as s:
            row = s.get(CutoutUsage, key, with_for_update=True)
            if row is None:
                row = CutoutUsage(period=key[0], provider=key[1],
                                  platform=key[2], photos=0, updated_at=_now())
                s.add(row)
                try:
                    s.flush()
                except IntegrityError:
                    s.rollback()
                    row = s.get(CutoutUsage, key, with_for_update=True)
                    if row is None:
                        raise
            if cap is not None and photos > 0 and row.photos + photos > cap:
                used = int(row.photos)
                s.commit()
                return {"ok": False, "used": used}
            row.photos = max(0, int(row.photos) + int(photos))
            row.updated_at = _now()
            s.commit()
            return {"ok": True, "used": int(row.photos)}
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: cutout_usage_add failed: {exc}")
        return None


def cutout_usage(period: str) -> Optional[list[dict]]:
    """Every engine's count for `period`: [{provider, platform, photos}]."""
    try:
        eng = _get_engine()
        if eng is None:
            return []
        with Session(eng) as s:
            rows = s.execute(select(CutoutUsage).where(
                CutoutUsage.period == period).order_by(
                CutoutUsage.provider, CutoutUsage.platform)).scalars().all()
            return [{"provider": r.provider, "platform": r.platform,
                     "photos": int(r.photos)} for r in rows]
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: cutout_usage failed: {exc}")
        return None


def token_status(user_id: str, period: str, free_quota: int) -> Optional[dict]:
    """Read-only balance snapshot (does not write the period rollover)."""
    try:
        eng = _get_engine()
        if eng is None:
            return None
        with Session(eng) as s:
            acct = s.get(TokenAccount, user_id)
            if acct is None:
                return {"free_used": 0, "free_remaining": free_quota, "purchased": 0}
            free_used = acct.free_used if acct.free_period == period else 0
            return {"free_used": free_used,
                    "free_remaining": max(0, free_quota - free_used),
                    "purchased": acct.purchased}
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: token_status failed: {exc}")
        return None


def plan_spend(free_quota: int, free_used: int, purchased: int,
               amount: int) -> Optional[tuple[int, int]]:
    """Pure arithmetic of one debit: how much comes from the free allowance vs
    the purchased balance. Returns (free_part, paid_part), or None when the
    combined balance can't cover it.

    Lives here, beside token_spend, because token_spend is its only caller and
    a debit rule with two implementations is a debit rule with none: this was a
    copy in services/tokens.py that the billing tests exercised while the row
    lock below ran its own inline version.
    """
    free_remaining = max(0, free_quota - max(0, free_used))
    if amount <= 0:
        return (0, 0)
    if free_remaining + purchased < amount:
        return None
    free_part = min(amount, free_remaining)
    return (free_part, amount - free_part)


def token_spend(user_id: str, cost: int, free_quota: int, period: str,
                feature: str = "") -> Optional[dict]:
    """Atomically debit `cost` tokens (free allowance first, then purchased).

    Returns {"ok": True, "entry_id", "free_part", "paid_part", ...} on
    success, {"ok": False, "reason": "insufficient", ...} when the balance
    can't cover it, or None on DB error (caller chooses the failure policy).
    """
    if cost <= 0:
        return {"ok": True, "entry_id": None, "free_part": 0, "paid_part": 0}
    try:
        eng = _get_engine()
        if eng is None:
            return None
        with Session(eng) as s:
            acct = _token_account(s, user_id, period)
            # What is left of the monthly allowance, for the balances this
            # reports back. The SPLIT itself is plan_spend's to decide.
            free_remaining = max(0, free_quota - acct.free_used)
            plan = plan_spend(free_quota, acct.free_used, acct.purchased, cost)
            if plan is None:
                s.commit()  # keep the period rollover even when declining
                return {"ok": False, "reason": "insufficient",
                        "free_remaining": free_remaining, "purchased": acct.purchased}
            free_part, paid_part = plan
            acct.free_used += free_part
            acct.purchased -= paid_part
            acct.updated_at = _now()
            entry = TokenLedger(id=_uuid.uuid4().hex, user_id=user_id, kind="spend",
                                feature=feature, tokens=-cost, free_part=free_part,
                                paid_part=paid_part, period=period, created_at=_now())
            s.add(entry)
            s.commit()
            return {"ok": True, "entry_id": entry.id, "free_part": free_part,
                    "paid_part": paid_part,
                    "free_remaining": free_remaining - free_part,
                    "purchased": acct.purchased}
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: token_spend failed: {exc}")
        return None


def token_refund(user_id: str, entry_id: str, units: Optional[int] = None) -> bool:
    """Reverse a spend (fully, or `units` tokens of it) — "only pay for AI
    that worked". Paid tokens come back first (they never expire, so they're
    worth more to the user); the free part is only restored while the spend's
    month is still current. Idempotent per (entry, units) via the unique ref.
    """
    try:
        eng = _get_engine()
        if eng is None:
            return False
        with Session(eng) as s:
            entry = s.get(TokenLedger, entry_id)
            if entry is None or entry.kind != "spend" or entry.user_id != user_id:
                return False
            total = entry.free_part + entry.paid_part
            # What this spend has ALREADY had given back. Both numbers below
            # depend on it: the clamp was against the spend total, so repeated
            # partial refunds could hand back more than was ever charged, and
            # the ref was keyed on this call's amount alone, so two partial
            # refunds of the SAME size against one spend collided on the unique
            # ref -- the second was rejected by the database and swallowed.
            # A bulk batch does exactly that: it refunds the failed cutouts
            # mid-run and the unused remainder in its finally, and when those
            # two are equal the seller silently lost the second refund.
            # Under the account's row lock, so two partial refunds of one
            # spend cannot both read the same `already` and together hand
            # back more than was ever charged. The lock is taken here rather
            # than below, where the balance is written, because it is THIS
            # read that the clamp depends on.
            acct = _token_account(s, user_id)
            already = int(s.execute(
                select(func.coalesce(func.sum(TokenLedger.tokens), 0))
                .where(TokenLedger.kind == "refund",
                       TokenLedger.user_id == user_id,
                       or_(TokenLedger.ref == entry_id,
                           TokenLedger.ref.like(f"{entry_id}:%")))
            ).scalar() or 0)
            remaining = max(0, total - already)
            amount = remaining if units is None else max(0, min(int(units), remaining))
            if amount == 0:
                return False
            paid_back = min(amount, max(0, entry.paid_part - already))
            free_back = amount - paid_back
            acct.purchased += paid_back
            if free_back and acct.free_period == entry.period:
                acct.free_used = max(0, acct.free_used - free_back)
            acct.updated_at = _now()
            # Full refunds keep the bare entry id, so refund_all stays safe to
            # re-run on every boot. A partial is keyed by where it starts as
            # well as its size, which makes consecutive partials distinct while
            # an exact replay of the same one still collides and no-ops.
            ref = entry_id if units is None else f"{entry_id}:{already}:{amount}"
            s.add(TokenLedger(id=_uuid.uuid4().hex, user_id=user_id, kind="refund",
                              feature=entry.feature, tokens=amount,
                              free_part=free_back, paid_part=paid_back,
                              period=entry.period, ref=ref, created_at=_now()))
            s.commit()
            return True
    except Exception as exc:  # noqa: BLE001 - duplicate ref lands here too
        log.info(f"db: token_refund skipped ({entry_id}): {exc}")
        return False


def token_credit(user_id: str, tokens: int, ref: Optional[str], kind: str = "purchase",
                 note: str = "") -> Optional[dict]:
    """Add purchased/granted tokens. Idempotent by `ref` (unique column):
    crediting the same Stripe session twice returns already=True instead of
    double-paying. Returns None on DB error."""
    if tokens <= 0:
        return None
    try:
        eng = _get_engine()
        if eng is None:
            return None
        with Session(eng) as s:
            if ref:
                existing = s.execute(
                    select(TokenLedger).where(TokenLedger.ref == ref)
                ).scalar_one_or_none()
                if existing is not None:
                    return {"ok": True, "already": True}
            acct = _token_account(s, user_id)
            acct.purchased += tokens
            acct.updated_at = _now()
            s.add(TokenLedger(id=_uuid.uuid4().hex, user_id=user_id, kind=kind,
                              tokens=tokens, paid_part=tokens, ref=ref, note=note[:255],
                              created_at=_now()))
            try:
                s.commit()
            except IntegrityError:  # lost the idempotency race on `ref`
                s.rollback()
                return {"ok": True, "already": True}
            # Any OTHER commit failure -- a dropped connection, a timeout --
            # falls to the handler below and answers None. It used to answer
            # {"already": True}, which the Stripe webhook acknowledged with a
            # 200: Stripe stopped retrying, no ledger row existed, and the
            # seller had paid for tokens they never received.
            return {"ok": True, "already": False, "purchased": acct.purchased}
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: token_credit failed: {exc}")
        return None


def token_reverse_purchase(ref: str, reason: str = "") -> Optional[dict]:
    """Claw back a purchase whose money went back to the buyer — a Stripe
    refund or a chargeback. Idempotent by a derived ref, so Stripe redelivering
    the event (it does) can't debit twice.

    Returns {"ok", "already", "reversed", "shortfall", "user_id"}, or None on a
    DB error / unknown purchase.

    The balance floors at zero rather than going negative. A negative balance
    would silently swallow the buyer's next legitimate purchase, which turns
    one refund into a second support problem — and for a chargeback the money
    is already gone either way. What was spent before the reversal is recorded
    as `shortfall` so the operator can see what it actually cost them.
    """
    if not ref:
        return None
    try:
        eng = _get_engine()
        if eng is None:
            return None
        with Session(eng) as s:
            purchase = s.execute(
                select(TokenLedger).where(TokenLedger.ref == ref)
            ).scalar_one_or_none()
            if purchase is None or purchase.kind not in ("purchase", "grant"):
                return None
            rev_ref = f"{ref}:reversed"
            if s.execute(select(TokenLedger).where(TokenLedger.ref == rev_ref)
                         ).scalar_one_or_none() is not None:
                return {"ok": True, "already": True, "user_id": purchase.user_id}
            acct = _token_account(s, purchase.user_id)
            amount = max(0, purchase.tokens)
            taken = min(amount, max(0, acct.purchased))
            acct.purchased -= taken
            acct.updated_at = _now()
            s.add(TokenLedger(
                id=_uuid.uuid4().hex, user_id=purchase.user_id, kind="reversal",
                tokens=-taken, paid_part=-taken, ref=rev_ref,
                note=(reason or "purchase reversed")[:255], created_at=_now()))
            try:
                s.commit()
            except IntegrityError:  # lost the idempotency race on `rev_ref`
                s.rollback()
                return {"ok": True, "already": True, "user_id": purchase.user_id}
            # Same rule as token_credit: a commit that failed for any other
            # reason is None, so Stripe redelivers instead of the clawback
            # being acknowledged and never applied.
            return {"ok": True, "already": False, "reversed": taken,
                    "shortfall": amount - taken, "user_id": purchase.user_id}
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: token_reverse_purchase failed: {exc}")
        return None


def token_history(user_id: str, limit: int = 50) -> list[dict]:
    """Recent ledger entries, newest first. RAISES on a read failure.

    `[]` meant both "nothing has been spent" and "the read threw", and the
    tokens dialog renders the first as "Nothing yet — your AI activity will
    show up here." That is the screen someone opens to find out whether they
    were charged for the identify that just failed, so a failure answering it
    with `[]` told them they were not. The dialog already has the other branch
    ("Couldn't load your activity"); it just never got the chance to show it.

    Unlike the balance functions below, this is a read for DISPLAY and takes
    no part in the billing invariant, so it follows this module's read policy
    rather than their deliberate return-None-and-let-the-caller-choose one.
    """
    eng = _get_engine()
    if eng is None:
        return []
    try:
        with Session(eng) as s:
            rows = s.execute(
                select(TokenLedger).where(TokenLedger.user_id == user_id)
                .order_by(TokenLedger.created_at.desc()).limit(limit)
            ).scalars().all()
            return [{"kind": r.kind, "feature": r.feature, "tokens": r.tokens,
                     "note": r.note,
                     "created_at": r.created_at.isoformat() if r.created_at else None}
                    for r in rows]
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: token_history failed: {exc}")
        raise StorageUnavailable(
            "We couldn’t load your activity just now. Try again in a moment."
        ) from exc


# --- notifications ---------------------------------------------------------

def _notification_to_dict(n: Notification) -> dict:
    return {
        "id": n.id,
        "kind": n.kind,
        "title": n.title,
        "body": n.body,
        "listing_id": n.listing_id or "",
        "data": n.data or {},
        "read": n.read_at is not None,
        "created_at": n.created_at.isoformat() if n.created_at else None,
    }


def add_notification(user_id: str, kind: str, title: str, body: str = "",
                     listing_id: str = "", data: Optional[dict] = None,
                     dedupe_key: Optional[str] = None) -> Optional[dict]:
    """Record one notification. Returns the new row, or None when nothing was
    written — either a row with the same `dedupe_key` already exists (the
    normal, expected case for a re-sync) or there's no DB. Never raises."""
    try:
        eng = _get_engine()
        if eng is None or not user_id:
            return None
        with Session(eng) as s:
            if dedupe_key:
                seen = s.execute(
                    select(Notification).where(Notification.dedupe_key == dedupe_key)
                ).scalar_one_or_none()
                if seen is not None:
                    return None
            row = Notification(
                id=_uuid.uuid4().hex, user_id=user_id, kind=kind[:32],
                title=title[:255], body=body[:512], listing_id=listing_id[:64],
                data=data or {}, dedupe_key=dedupe_key, created_at=_now())
            s.add(row)
            try:
                s.commit()
            except IntegrityError:
                # Lost the dedupe race: another writer recorded this same
                # event between the read above and this commit. Expected.
                # Only this: a blanket except here also took a dropped
                # connection for "already recorded", so a sale's
                # notification could vanish without a line in the log.
                s.rollback()
                return None
            return _notification_to_dict(row)
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: add_notification failed: {exc}")
        return None


def list_notifications(user_id: str, limit: int = 50,
                       unread_only: bool = False) -> list[dict]:
    """Newest first. Never raises."""
    try:
        eng = _get_engine()
        if eng is None or not user_id:
            return []
        with Session(eng) as s:
            q = select(Notification).where(Notification.user_id == user_id)
            if unread_only:
                q = q.where(Notification.read_at.is_(None))
            q = q.order_by(Notification.created_at.desc()).limit(limit)
            return [_notification_to_dict(n) for n in s.execute(q).scalars().all()]
    except Exception as exc:  # noqa: BLE001 - reported, never swallowed
        # Not []. The bell's empty state says "Nothing yet — when an item
        # sells, it lands here so you can ship it fast", which is a claim
        # about the seller's SALES; answering it from a failed read turns one
        # Neon blip into "nothing has sold" on the surface someone checks to
        # find out whether they owe a buyer a parcel. Same rule as
        # list_listings. No database configured is still [] — a
        # configuration, not a failure.
        log.warning(f"db: list_notifications failed: {exc}")
        raise StorageUnavailable(
            "We couldn't load your notifications just now.") from exc


def unread_notification_count(user_id: str) -> int:
    try:
        eng = _get_engine()
        if eng is None or not user_id:
            return 0
        with Session(eng) as s:
            # COUNT in the database, like count_foreign_listings above and for
            # the same reason: this ran on every /api/notifications poll and
            # dragged one row per unread notification across the cross-region
            # link to compute a length. A synced store mints one of these per
            # sale, so the cost grew with the seller's success.
            return int(s.execute(
                select(func.count())
                .select_from(Notification)
                .where(Notification.user_id == user_id,
                       Notification.read_at.is_(None))
            ).scalar() or 0)
    except Exception as exc:  # noqa: BLE001 - reported, never swallowed
        # A badge of zero is the same claim as the empty list above.
        log.warning(f"db: unread_notification_count failed: {exc}")
        raise StorageUnavailable(
            "We couldn't count your notifications just now.") from exc


def mark_notifications_read(user_id: str,
                            ids: Optional[list[str]] = None) -> int:
    """Mark some (or, with ids=None, all) of a user's notifications read.
    Returns how many changed. Always scoped to the owner. Never raises."""
    try:
        eng = _get_engine()
        if eng is None or not user_id:
            return 0
        with Session(eng) as s:
            # One UPDATE, rather than loading every unread row into the
            # session to stamp each in Python and flush it back.
            q = update(Notification).where(Notification.user_id == user_id,
                                           Notification.read_at.is_(None))
            if ids is not None:
                if not ids:
                    return 0
                q = q.where(Notification.id.in_(list(ids)[:200]))
            changed = s.execute(
                q.values(read_at=_now())
                .execution_options(synchronize_session=False)).rowcount
            s.commit()
            return int(changed or 0)
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: mark_notifications_read failed: {exc}")
        return 0


def update_notification_data(user_id: str, notification_id: str,
                             patch: dict) -> bool:
    """Merge `patch` into one notification's `data`. Owner-scoped, so one
    seller's id can never write another seller's row. True when a row
    changed. Never raises.

    A NEW dict is assigned rather than the stored one edited in place: the
    JSON column does not track mutation, so an in-place edit is a write that
    silently never reaches the database.
    """
    try:
        eng = _get_engine()
        if eng is None or not user_id or not notification_id or not patch:
            return False
        with Session(eng) as s:
            row = s.execute(
                select(Notification).where(Notification.id == notification_id,
                                           Notification.user_id == user_id)
            ).scalar_one_or_none()
            if row is None:
                return False
            row.data = {**(row.data or {}), **patch}
            s.commit()
            return True
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: update_notification_data failed: {exc}")
        return False


# db_status() round-trips to the DB, and several hot paths call it per
# request (login errors, /api/listings payloads) — a short TTL keeps the
# probe honest about outages without paying a SELECT on every call.
_STATUS_TTL = 30  # seconds
_status_cache: tuple[float, dict] | None = None


def db_status(refresh: bool = False) -> dict:
    """Health probe: is a DB configured, and can we actually reach it?
    Cached briefly (see _STATUS_TTL).

    `refresh` takes a new reading regardless of the cache. It exists for the
    background refresher in main, which keeps this cache warm so that request
    handlers - /api/health above all - are always served from it and never
    pay for the round trip themselves.
    """
    global _status_cache
    if not enabled():
        return {"configured": False, "connected": False}
    if (not refresh and _status_cache
            and _time.time() - _status_cache[0] < _STATUS_TTL):
        return _status_cache[1]
    try:
        eng = _get_engine()
        # Actually round-trip to the DB. _get_engine() only reaches the server
        # on first call (create_all); afterwards it returns a cached engine, so
        # without this the probe would report "connected" even if the DB later
        # went down.
        with eng.connect() as conn:
            conn.execute(text("SELECT 1"))
        result = {"configured": True, "connected": True}
    except Exception as exc:  # noqa: BLE001
        result = {"configured": True, "connected": False, "error": str(exc)}
    _status_cache = (_time.time(), result)
    return result


# --- superadmin console -----------------------------------------------------
#
# Cross-user reads, prefixed admin_ so they are greppable: everything above
# this line is scoped to one user_id, and only the /api/admin routes (gated
# by deps.require_superadmin) may call what is below it. All of them follow
# the module's read policy for reads that feed a REPORT: a failure RAISES
# rather than answering zeros — the console renders "couldn't check", never
# an invented 0 (the same dash-not-zero contract the dashboard has).

def admin_audit(actor: dict, action: str, target_type: str = "",
                target_id: str = "", ip: str = "",
                data: Optional[dict] = None) -> str:
    """Write one audit row and return its id. RAISES when it did not commit.

    Called BEFORE the mutation it records: an admin action that cannot be
    written down does not run. If the mutation then fails, the row records an
    attempt and the route's error response says it did not complete — for
    token grants the ledger `ref` carries this row's id, so reconciling the
    two is mechanical.
    """
    try:
        eng = _get_engine()
        if eng is None:
            raise StorageUnavailable("no database configured")
        row_id = _uuid.uuid4().hex
        with Session(eng) as s:
            s.add(AdminAuditLog(
                id=row_id,
                actor_id=str(actor.get("id") or ""),
                actor_email=str(actor.get("email") or "")[:255],
                action=action[:48],
                target_type=target_type[:16],
                target_id=str(target_id or "")[:64],
                ip=(ip or "")[:64],
                data=data,
                created_at=_now()))
            s.commit()
        return row_id
    except StorageUnavailable:
        raise
    except Exception as exc:  # noqa: BLE001 - reported, never swallowed
        log.warning(f"db: admin_audit failed: {exc}")
        raise StorageUnavailable(
            "Couldn't record this admin action, so it was not performed. "
            "Try again in a moment.") from exc


def admin_audit_list(limit: int = 50,
                     before: Optional[tuple[_dt.datetime, str]] = None
                     ) -> list[dict]:
    """The audit trail, newest first. Keyset on (created_at, id) — same
    spelled-out OR shape as list_listings, and RAISES on a read failure."""
    eng = _get_engine()
    if eng is None:
        return []
    try:
        with Session(eng) as s:
            q = select(AdminAuditLog)
            if before is not None:
                q = q.where(_page_after(before, AdminAuditLog.created_at,
                                        AdminAuditLog.id))
            q = q.order_by(AdminAuditLog.created_at.desc(),
                           AdminAuditLog.id.desc()).limit(limit)
            rows = s.execute(q).scalars().all()
            return [{"id": r.id, "actor_id": r.actor_id,
                     "actor_email": r.actor_email, "action": r.action,
                     "target_type": r.target_type, "target_id": r.target_id,
                     "ip": r.ip, "data": r.data or {},
                     "created_at": r.created_at.isoformat()
                     if r.created_at else None} for r in rows]
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: admin_audit_list failed: {exc}")
        raise StorageUnavailable(
            "Couldn't read the audit log just now. Try again in a moment."
        ) from exc


# --- error events -----------------------------------------------------------
#
# The one write path below this line that does NOT raise, and the exception is
# deliberate. Everything else here follows the module read policy above: a
# report that cannot be read says so rather than inventing a zero, and
# admin_audit refuses to let an unrecordable action run. Recording an ERROR is
# the opposite trade — the failure already happened to a seller, and turning it
# into a second, unhandled failure to complain about the bookkeeping helps
# nobody. So the writer swallows and the READER still raises.

def record_error_event(*, fingerprint: str, kind: str = "backend",
                       level: str = "ERROR", severity: str = "low",
                       exc_type: str = "", message: str = "",
                       traceback: str = "", route: str = "", method: str = "",
                       status=None, reference: str = "", build: str = "",
                       module: str = "", func: str = "", lineno=None,
                       user_id: str = "", occurrences: int = 1,
                       extra: Optional[dict] = None) -> bool:
    """Upsert one distinct failure. Returns whether it landed. NEVER raises.

    A new fingerprint inserts; a known one bumps `count` and moves
    `last_seen`, keeping the FIRST message and traceback — the first
    occurrence is the one that happened before anything else started failing
    in response to it.

    The IntegrityError branch is not theoretical: two writers racing on a
    genuinely new bug both find nothing and both insert. The unique
    constraint picks a winner and the loser takes the update path, which is
    exactly the behaviour add_notification gets from its dedupe_key.
    """
    if not fingerprint:
        return False
    try:
        # Inside the try: _get_engine() runs create_all on first call and
        # RAISES when the database is unreachable, which is precisely the
        # case this function promises to survive.
        eng = _get_engine()
        if eng is None:
            return False
        now = _now()
        bump = max(1, int(occurrences or 1))
        with Session(eng) as s:
            row = s.execute(
                select(ErrorEvent).where(
                    ErrorEvent.fingerprint == fingerprint)).scalar_one_or_none()
            if row is None:
                s.add(ErrorEvent(
                    id=_uuid.uuid4().hex, fingerprint=fingerprint[:64],
                    kind=kind[:16], level=level[:16], severity=severity[:8],
                    exc_type=exc_type[:120], message=message[:2000],
                    traceback=traceback[:8000], route=route[:200],
                    method=method[:8],
                    status=int(status) if isinstance(status, int) else None,
                    reference=reference[:16], build=build[:40],
                    module=module[:120], func=func[:120],
                    lineno=int(lineno) if isinstance(lineno, int) else None,
                    user_id=user_id[:64], count=bump,
                    first_seen=now, last_seen=now, data=extra or None))
                try:
                    s.commit()
                    return True
                except IntegrityError:
                    s.rollback()
                    row = s.execute(
                        select(ErrorEvent).where(
                            ErrorEvent.fingerprint == fingerprint)
                    ).scalar_one_or_none()
                    if row is None:
                        return False
            row.count = (row.count or 0) + bump
            row.last_seen = now
            row.severity = severity[:8] or row.severity
            if reference:
                row.reference = reference[:16]
            if build:
                row.build = build[:40]
            if route:
                row.route = route[:200]
            # A traceback arriving later than the first sighting is strictly
            # more than we had; take it. Never overwrite one we already hold.
            if traceback and not row.traceback:
                row.traceback = traceback[:8000]
            s.commit()
        return True
    except Exception as exc:  # noqa: BLE001 - see the note above this function
        log.debug(f"db: record_error_event failed: {exc}")
        return False


def error_events_list(limit: int = 50,
                      before: Optional[tuple[_dt.datetime, str]] = None,
                      since_hours: int = 0, min_severity: str = "",
                      include_resolved: bool = True) -> list[dict]:
    """Distinct failures, most recently seen first. RAISES on a read failure.

    Keyset on (last_seen, id) — the same spelled-out OR shape as
    admin_audit_list and list_listings, so the console's "load older" button
    behaves identically here.
    """
    try:
        eng = _get_engine()
        if eng is None:
            return []
        with Session(eng) as s:
            q = select(ErrorEvent)
            if before is not None:
                q = q.where(_page_after(before, ErrorEvent.last_seen,
                                        ErrorEvent.id))
            if since_hours:
                cutoff = _now() - _dt.timedelta(hours=int(since_hours))
                q = q.where(ErrorEvent.last_seen >= cutoff)
            if min_severity == "high":
                q = q.where(ErrorEvent.severity == "high")
            elif min_severity == "medium":
                q = q.where(ErrorEvent.severity.in_(("high", "medium")))
            if not include_resolved:
                q = q.where(ErrorEvent.resolved_at.is_(None))
            q = q.order_by(ErrorEvent.last_seen.desc(),
                           ErrorEvent.id.desc()).limit(limit)
            return [_error_event_dict(r) for r in s.execute(q).scalars().all()]
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: error_events_list failed: {exc}")
        raise StorageUnavailable(
            "Couldn't read the error log just now. Try again in a moment."
        ) from exc


def _error_event_dict(r: "ErrorEvent") -> dict:
    return {"id": r.id, "fingerprint": r.fingerprint, "kind": r.kind,
            "level": r.level, "severity": r.severity, "exc_type": r.exc_type,
            "message": r.message, "traceback": r.traceback, "route": r.route,
            "method": r.method, "status": r.status, "reference": r.reference,
            "build": r.build, "module": r.module, "func": r.func,
            "lineno": r.lineno, "user_id": r.user_id, "count": r.count,
            "first_seen": r.first_seen.isoformat() if r.first_seen else None,
            "last_seen": r.last_seen.isoformat() if r.last_seen else None,
            "resolved_at": (r.resolved_at.isoformat()
                            if r.resolved_at else None),
            "fix_pr": r.fix_pr, "data": r.data or {}}


def mark_error_fixed(fingerprint: str, pr: str = "") -> bool:
    """Record that a fix has been proposed for this failure. Never raises.

    Sets `resolved_at` so the daily job stops proposing another one. It is
    never cleared automatically: if the bug comes back, `last_seen` moves and
    the row surfaces again on its own, which is a fact rather than somebody's
    guess about whether the fix worked.
    """
    if not fingerprint:
        return False
    try:
        eng = _get_engine()  # raises when unreachable — see record_error_event
        if eng is None:
            return False
        with Session(eng) as s:
            row = s.execute(
                select(ErrorEvent).where(
                    ErrorEvent.fingerprint == fingerprint)).scalar_one_or_none()
            if row is None:
                return False
            row.resolved_at = _now()
            row.fix_pr = (pr or "")[:200]
            s.commit()
        return True
    except Exception as exc:  # noqa: BLE001
        log.debug(f"db: mark_error_fixed failed: {exc}")
        return False


def prune_error_events(ttl_days: int = 30) -> int:
    """Drop failures nothing has seen in `ttl_days`. Returns rows removed.

    Aggregation already bounds the table by how many DISTINCT things are
    broken. This bounds how long a fixed one keeps being listed.
    """
    if ttl_days <= 0:
        return 0
    try:
        eng = _get_engine()  # raises when unreachable — see record_error_event
        if eng is None:
            return 0
        cutoff = _now() - _dt.timedelta(days=int(ttl_days))
        with Session(eng) as s:
            result = s.execute(
                delete(ErrorEvent).where(ErrorEvent.last_seen < cutoff))
            s.commit()
            return int(result.rowcount or 0)
    except Exception as exc:  # noqa: BLE001
        log.debug(f"db: prune_error_events failed: {exc}")
        return 0


def _as_float(value) -> Optional[float]:
    """A JSON-extracted number as a float, or None — never a dialect's
    choice of text vs numeric."""
    if value in (None, ""):
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _admin_user_row(u: User) -> dict:
    """A user as the console sees one. NEVER the password hash."""
    disabled = getattr(u, "disabled_at", None)
    return {"id": u.id, "email": u.email,
            "display_name": getattr(u, "display_name", "") or "",
            "role": getattr(u, "role", None) or "user",
            "disabled_at": disabled.isoformat() if disabled else None,
            "created_at": u.created_at.isoformat() if u.created_at else None}


def admin_list_users(limit: int = 50,
                     before: Optional[tuple[_dt.datetime, str]] = None,
                     q: str = "") -> list[dict]:
    """A page of accounts, newest first. RAISES on a read failure.

    `q` narrows by email/display-name substring (case-insensitive,
    autoescaped so a literal % is a percent sign) or exact user id. Keyset
    on (created_at, id) for the same reason the listings pager is: a signup
    between two page loads shifts every row an OFFSET would count past.
    """
    eng = _get_engine()
    if eng is None:
        return []
    try:
        with Session(eng) as s:
            query = select(User)
            q = (q or "").strip()
            if q:
                query = query.where(or_(
                    User.email.icontains(q, autoescape=True),
                    User.display_name.icontains(q, autoescape=True),
                    User.id == q))
            if before is not None:
                query = query.where(_page_after(before, User.created_at,
                                                User.id))
            query = query.order_by(User.created_at.desc(),
                                   User.id.desc()).limit(limit)
            rows = s.execute(query).scalars().all()
            return [_admin_user_row(u) for u in rows]
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: admin_list_users failed: {exc}")
        raise StorageUnavailable(
            "Couldn't load the accounts just now. Try again in a moment."
        ) from exc


def admin_count_users() -> int:
    """How many accounts exist. RAISES on a read failure — a zero here is a
    claim about the whole platform, not a blank."""
    eng = _get_engine()
    if eng is None:
        return 0
    try:
        with Session(eng) as s:
            return int(s.execute(
                select(func.count()).select_from(User)).scalar() or 0)
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: admin_count_users failed: {exc}")
        raise StorageUnavailable("couldn't count the accounts") from exc


def admin_user_rollups(user_ids: Sequence[str]) -> dict[str, dict]:
    """Per-account facts for one PAGE of users, in four grouped queries.

    Grouped over the page's ids rather than queried per row: the users list
    renders fifty rows, and a lookup per row per fact is the N+1 that makes
    the console unusable against a cross-region database. RAISES on a read
    failure. Secrets never leave this function — connections are reported as
    marketplace names, not tokens.
    """
    ids = [str(i) for i in user_ids if str(i)]
    out: dict[str, dict] = {
        uid: {"listings": 0, "last_active": None, "tokens": None,
              "connections": []} for uid in ids}
    if not ids:
        return out
    if len(ids) > _MAX_IDS_PER_LOOKUP:
        raise ValueError(
            f"admin_user_rollups was asked for {len(ids)} ids; bound the "
            f"caller's input (max {_MAX_IDS_PER_LOOKUP})")
    eng = _get_engine()
    if eng is None:
        return out
    try:
        with Session(eng) as s:
            for uid, count, latest in s.execute(
                    select(ListingRecord.user_id, func.count(),
                           func.max(ListingRecord.updated_at))
                    .where(ListingRecord.user_id.in_(ids))
                    .group_by(ListingRecord.user_id)):
                out[uid]["listings"] = int(count or 0)
                out[uid]["last_active"] = (latest.isoformat()
                                           if latest else None)
            for acct in s.execute(
                    select(TokenAccount)
                    .where(TokenAccount.user_id.in_(ids))).scalars():
                out[acct.user_id]["tokens"] = {
                    "purchased": acct.purchased,
                    "free_used": acct.free_used,
                    "free_period": acct.free_period}
            for uid, username in s.execute(
                    select(EbayAccount.user_id, EbayAccount.ebay_username)
                    .where(EbayAccount.user_id.in_(ids))
                    .where(EbayAccount.refresh_token != "")):
                out[uid]["connections"].append(
                    {"marketplace": "ebay", "username": username or ""})
            for uid, marketplace, username in s.execute(
                    select(MarketplaceAccount.user_id,
                           MarketplaceAccount.marketplace,
                           MarketplaceAccount.external_username)
                    .where(MarketplaceAccount.user_id.in_(ids))
                    .where(MarketplaceAccount.refresh_token != "")):
                out[uid]["connections"].append(
                    {"marketplace": marketplace, "username": username or ""})
            return out
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: admin_user_rollups failed: {exc}")
        raise StorageUnavailable(
            "Couldn't load the account details just now. Try again in a "
            "moment.") from exc


def admin_get_user(user_id: str) -> Optional[dict]:
    """One account in full (still never the password hash): the row, the
    rollup, per-status listing counts, and recent ledger entries. None for an
    unknown user; RAISES on a read failure."""
    eng = _get_engine()
    if eng is None:
        return None
    try:
        with Session(eng) as s:
            u = s.get(User, user_id)
            if u is None:
                return None
            by_status = {status: int(count or 0) for status, count in s.execute(
                select(ListingRecord.status, func.count())
                .where(ListingRecord.user_id == user_id)
                .group_by(ListingRecord.status))}
        detail = _admin_user_row(u)
        detail["listings_by_status"] = by_status
        detail.update(admin_user_rollups([user_id])[user_id])
        detail["ledger"] = token_history(user_id, limit=20)
        return detail
    except StorageUnavailable:
        raise
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: admin_get_user failed: {exc}")
        raise StorageUnavailable(
            "Couldn't load that account just now. Try again in a moment."
        ) from exc


def admin_platform_kpis(days: int = 30) -> dict:
    """The Overview numbers, over a window of `days`. RAISES on failure.

    Scalar aggregates run in SQL; the daily signup series and the sold-value
    sums are bucketed in Python from narrow column reads. Deliberately so:
    cross-dialect date truncation (SQLite's date() vs Postgres date_trunc) is
    a portability trap the SQLite-based suite would never catch, and sold
    money lives inside the listings' JSON where `sold_price` may be absent —
    the fallback to asking price mirrors lib/sales.js (`approx` counts how
    often it was used, so the number is labeled, not laundered).
    """
    days = max(1, int(days))
    since = _now() - _dt.timedelta(days=days)
    eng = _get_engine()
    if eng is None:
        return {"available": False}
    try:
        with Session(eng) as s:
            users_total = int(s.execute(
                select(func.count()).select_from(User)).scalar() or 0)
            signup_stamps = [row for row in s.execute(
                select(User.created_at).where(User.created_at >= since)
            ).scalars() if row is not None]
            active: set[str] = set(s.execute(
                select(ListingRecord.user_id).distinct()
                .where(ListingRecord.updated_at >= since)
                .where(ListingRecord.user_id.is_not(None))).scalars())
            active.update(s.execute(
                select(TokenLedger.user_id).distinct()
                .where(TokenLedger.created_at >= since)).scalars())
            by_status = {status: int(count or 0) for status, count in s.execute(
                select(ListingRecord.status, func.count())
                .group_by(ListingRecord.status))}
            sold_rows = s.execute(
                select(_json_text(ListingRecord.data, "sold_at"),
                       _json_text(ListingRecord.data, "sold_price"),
                       _json_text(ListingRecord.data, "price"),
                       _json_text(ListingRecord.data, "currency"))
                .where(ListingRecord.status == "sold")).all()
            token_kinds = {kind: {"count": int(count or 0),
                                  "tokens": int(total or 0),
                                  "paid_part": int(paid or 0)}
                           for kind, count, total, paid in s.execute(
                               select(TokenLedger.kind, func.count(),
                                      func.sum(TokenLedger.tokens),
                                      func.sum(TokenLedger.paid_part))
                               .where(TokenLedger.created_at >= since)
                               .group_by(TokenLedger.kind))}
            feature_usage = [{"feature": feature or "",
                              "count": int(count or 0),
                              "tokens": -int(total or 0)}
                             for feature, count, total in s.execute(
                                 select(TokenLedger.feature, func.count(),
                                        func.sum(TokenLedger.tokens))
                                 .where(TokenLedger.kind == "spend")
                                 .where(TokenLedger.created_at >= since)
                                 .group_by(TokenLedger.feature))]
        return {
            "available": True,
            "days": days,
            "users": {"total": users_total,
                      "signups": len(signup_stamps),
                      "signup_series": _daily_series(signup_stamps, since,
                                                     days),
                      "active": len(active)},
            "listings": {"by_status": by_status,
                         "total": sum(by_status.values())},
            "sales": _sold_summary(sold_rows, since),
            "tokens": {"by_kind": token_kinds,
                       "features": sorted(feature_usage,
                                          key=lambda f: -f["tokens"])},
        }
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: admin_platform_kpis failed: {exc}")
        raise StorageUnavailable(
            "Couldn't load the platform numbers just now. Try again in a "
            "moment.") from exc


def _daily_series(stamps: list, since: _dt.datetime, days: int) -> list[dict]:
    """Per-day counts for `stamps`, oldest day first, zero-filled so the
    sparkline's x-axis is time rather than 'days on which something
    happened'."""
    counts: dict[str, int] = {}
    for stamp in stamps:
        if stamp.tzinfo is None:
            # SQLite hands back naive datetimes; stamps are written UTC.
            stamp = stamp.replace(tzinfo=_dt.timezone.utc)
        counts[stamp.date().isoformat()] = \
            counts.get(stamp.date().isoformat(), 0) + 1
    start = since.date()
    out = []
    for offset in range(days + 1):
        day = (start + _dt.timedelta(days=offset)).isoformat()
        out.append({"day": day, "count": counts.get(day, 0)})
    return out


def _sold_summary(rows: list, since: _dt.datetime) -> dict:
    """Sold count and value inside the window, from the JSON fields.

    Mirrors lib/sales.js: the sale price is sold_price, falling back to the
    asking price (counted in `approx`); a row with no parseable sold_at is
    `undated` and excluded from the windowed numbers rather than guessed
    into them; mixed currencies are reported, not summed together silently.
    """
    count = 0
    value = 0.0
    approx = 0
    undated = 0
    currencies: set[str] = set()
    for sold_at, sold_price, price, currency in rows:
        when = None
        try:
            when = _dt.datetime.fromisoformat(str(sold_at)) if sold_at else None
        except ValueError:
            when = None
        if when is None:
            undated += 1
            continue
        if when.tzinfo is None:
            when = when.replace(tzinfo=_dt.timezone.utc)
        if when < since:
            continue
        count += 1
        raw = sold_price if sold_price not in (None, "") else price
        if sold_price in (None, ""):
            approx += 1
        try:
            value += float(raw)
        except (TypeError, ValueError):
            pass
        currencies.add(str(currency) if currency else "USD")
    return {"count": count, "value": round(value, 2), "approx": approx,
            "undated": undated,
            "mixed_currency": len(currencies) > 1,
            "currency": (sorted(currencies)[0] if len(currencies) == 1
                         else None)}


def admin_ledger(limit: int = 50,
                 before: Optional[tuple[_dt.datetime, str]] = None,
                 kind: str = "", user_id: str = "") -> list[dict]:
    """The global token ledger, newest first. RAISES on a read failure.

    Unlike token_history (a user's own view), this one carries user_id and
    ref — the operator reconciling a Stripe dispute needs both.
    """
    eng = _get_engine()
    if eng is None:
        return []
    try:
        with Session(eng) as s:
            q = select(TokenLedger)
            if kind:
                q = q.where(TokenLedger.kind == kind)
            if user_id:
                q = q.where(TokenLedger.user_id == user_id)
            if before is not None:
                q = q.where(_page_after(before, TokenLedger.created_at,
                                        TokenLedger.id))
            q = q.order_by(TokenLedger.created_at.desc(),
                           TokenLedger.id.desc()).limit(limit)
            rows = s.execute(q).scalars().all()
            return [{"id": r.id, "user_id": r.user_id, "kind": r.kind,
                     "feature": r.feature, "tokens": r.tokens,
                     "free_part": r.free_part, "paid_part": r.paid_part,
                     "ref": r.ref, "note": r.note,
                     "created_at": r.created_at.isoformat()
                     if r.created_at else None} for r in rows]
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: admin_ledger failed: {exc}")
        raise StorageUnavailable(
            "Couldn't read the ledger just now. Try again in a moment."
        ) from exc


def admin_list_listings(limit: int = 50,
                        before: Optional[tuple[_dt.datetime, str]] = None,
                        q: str = "", status: str = "",
                        user_id: str = "") -> list[dict]:
    """A cross-user page of listing SUMMARIES, newest first. RAISES on a
    read failure.

    Summaries only — id, owner, status, title, money fields — never the
    whole `data` blob: a page of fifty full documents is megabytes of other
    people's sync ledgers shipped to render five columns (the same reasoning
    as LIST_OMITTED_LISTING_FIELDS, one step further).
    """
    eng = _get_engine()
    if eng is None:
        return []
    try:
        with Session(eng) as s:
            query = select(ListingRecord.id, ListingRecord.user_id,
                           ListingRecord.status, ListingRecord.title,
                           ListingRecord.updated_at,
                           _json_text(ListingRecord.data, "price"),
                           _json_text(ListingRecord.data, "sold_price"),
                           _json_text(ListingRecord.data, "currency"))
            q = (q or "").strip()
            if q:
                query = query.where(or_(
                    ListingRecord.title.icontains(q, autoescape=True),
                    ListingRecord.id == q))
            if status:
                query = query.where(ListingRecord.status == status)
            if user_id:
                query = query.where(ListingRecord.user_id == user_id)
            if before is not None:
                query = query.where(_page_after(before, ListingRecord.updated_at,
                                                ListingRecord.id))
            query = query.order_by(ListingRecord.updated_at.desc(),
                                   ListingRecord.id.desc()).limit(limit)
            # ->> hands back TEXT on Postgres and a real number on SQLite's
            # JSON_EXTRACT; normalize so the API's shape is not a dialect's.
            return [{"id": rid, "user_id": uid, "status": st, "title": title,
                     "updated_at": updated.isoformat() if updated else None,
                     "price": _as_float(price),
                     "sold_price": _as_float(sold_price),
                     "currency": currency}
                    for rid, uid, st, title, updated, price, sold_price,
                    currency in s.execute(query)]
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: admin_list_listings failed: {exc}")
        raise StorageUnavailable(
            "Couldn't load the listings just now. Try again in a moment."
        ) from exc


# --- expert knowledge (the reference links that teach an expert) ------------
#
# Two scopes, and keeping them apart is a security property rather than a
# convenience. A "global" reference is a superadmin's and reaches every
# draft in the app; an "account" reference is one seller's and must reach
# theirs and nobody else's.
#
# Every read below therefore spells the predicate out as
#
#     enabled AND (scope = 'global' OR (scope = 'account' AND account_id = ?))
#
# rather than anything that could let an empty account_id stand in for "any".
# A global row carries account_id = "", so `account_id = :uid OR account_id =
# ""` would look correct, pass its tests, and hand one seller's private
# references to a caller with no account.

def expert_knowledge_add(expert: str, url: str, note: str, *, scope: str,
                         account_id: str, added_by: str) -> str:
    """Save a reference link. Returns its id.

    `scope` is the CALLER'S to decide and the route's to police -- this
    function does not look at who is asking. main derives it from the session
    (a superadmin may ask for "global"; everybody else gets "account"
    regardless of what they sent), so that the rule lives in one place next
    to the auth check rather than in two places that can disagree.
    """
    import hashlib

    eng = _get_engine()
    if eng is None:
        raise StorageUnavailable("no database configured")
    scope = "global" if str(scope).strip().lower() == "global" else "account"
    if scope == "account" and not account_id:
        raise ValueError("an account-scoped reference needs an account")
    row_id = _uuid.uuid4().hex
    normalised = str(url or "").strip()
    try:
        with Session(eng) as s:
            s.add(ExpertKnowledge(
                id=row_id,
                expert=str(expert or "").strip().lower()[:32],
                url=normalised[:2000],
                url_hash=hashlib.sha256(normalised.encode()).hexdigest(),
                note=str(note or "").strip()[:2000],
                distillate="",
                scope=scope,
                account_id="" if scope == "global" else str(account_id)[:64],
                added_by=str(added_by or "")[:64],
                added_at=_now(),
                enabled=True))
            s.commit()
        return row_id
    except Exception as exc:  # noqa: BLE001 - reported, never swallowed
        log.warning(f"db: expert_knowledge_add failed: {exc}")
        raise StorageUnavailable(
            "Couldn't save that reference just now. Try again in a moment."
        ) from exc


def expert_knowledge_for(expert: str, account_id: str) -> list[dict]:
    """The enabled references this account may read for `expert`.

    The globals plus this account's own, and nothing else. Returns [] on a
    read failure rather than raising: a reference is an enrichment, and a
    draft is worth more than one -- the same contract every other
    best-effort enrichment in this app has.
    """
    eng = _get_engine()
    if eng is None:
        return []
    name = str(expert or "").strip().lower()
    uid = str(account_id or "")
    try:
        with Session(eng) as s:
            q = select(ExpertKnowledge).where(
                ExpertKnowledge.expert == name,
                ExpertKnowledge.enabled.is_(True),
                # Spelled out. See the note above this section.
                or_(ExpertKnowledge.scope == "global",
                    and_(ExpertKnowledge.scope == "account",
                         ExpertKnowledge.account_id == uid)
                    if uid else ExpertKnowledge.scope == "global"),
            ).order_by(ExpertKnowledge.added_at.desc()).limit(20)
            return [_knowledge_dict(r) for r in s.scalars(q).all()]
    except Exception as exc:  # noqa: BLE001 - a draft beats a reference
        log.info("db: expert_knowledge_for failed: %s", exc)
        return []


def expert_knowledge_list(account_id: str, expert: str = "",
                          include_global: bool = True) -> list[dict]:
    """Everything this account may SEE in the settings screen -- enabled or
    not, so a disabled reference can be turned back on."""
    eng = _get_engine()
    if eng is None:
        return []
    uid = str(account_id or "")
    try:
        with Session(eng) as s:
            q = select(ExpertKnowledge)
            if expert:
                q = q.where(ExpertKnowledge.expert == expert.strip().lower())
            own = and_(ExpertKnowledge.scope == "account",
                       ExpertKnowledge.account_id == uid)
            q = q.where(or_(ExpertKnowledge.scope == "global", own)
                        if include_global and uid else
                        (own if uid else ExpertKnowledge.scope == "global"))
            q = q.order_by(ExpertKnowledge.added_at.desc()).limit(200)
            return [_knowledge_dict(r) for r in s.scalars(q).all()]
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: expert_knowledge_list failed: {exc}")
        raise StorageUnavailable(
            "Couldn't load your references just now. Try again in a moment."
        ) from exc


def expert_knowledge_get(record_id: str) -> Optional[dict]:
    """One reference, or None when there is no such row. RAISES on a read
    failure: the routes turn None into a 404, and an unclassified error into
    a 500, where an outage is a 503 everywhere else."""
    eng = _get_engine()
    if eng is None:
        return None
    try:
        with Session(eng) as s:
            row = s.get(ExpertKnowledge, str(record_id or ""))
            return _knowledge_dict(row) if row else None
    except Exception as exc:  # noqa: BLE001 - reported, never swallowed
        log.warning(f"db: expert_knowledge_get failed: {exc}")
        raise StorageUnavailable(
            "Couldn't load that reference just now. Try again in a moment."
        ) from exc


def expert_knowledge_update(record_id: str, **fields) -> bool:
    """Change a reference. Only the fields named are touched.

    OWNERSHIP IS NOT CHECKED HERE -- the route checks it, because the route is
    what test_every_scoped_route_checks_the_owner reads and what knows who is
    asking. Returns whether a row was changed.
    """
    eng = _get_engine()
    if eng is None:
        raise StorageUnavailable("no database configured")
    allowed = {"note", "distillate", "enabled", "last_fetched",
               "distilled_at", "fetch_error"}
    changes = {k: v for k, v in fields.items() if k in allowed}
    if not changes:
        return False
    try:
        with Session(eng) as s:
            row = s.get(ExpertKnowledge, str(record_id or ""))
            if row is None:
                return False
            for key, value in changes.items():
                setattr(row, key, value)
            s.commit()
        return True
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: expert_knowledge_update failed: {exc}")
        raise StorageUnavailable(
            "Couldn't save that change just now. Try again in a moment."
        ) from exc


def expert_knowledge_delete(record_id: str) -> bool:
    """Remove a reference. Ownership is the route's to check."""
    eng = _get_engine()
    if eng is None:
        raise StorageUnavailable("no database configured")
    try:
        with Session(eng) as s:
            row = s.get(ExpertKnowledge, str(record_id or ""))
            if row is None:
                return False
            s.delete(row)
            s.commit()
        return True
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: expert_knowledge_delete failed: {exc}")
        raise StorageUnavailable(
            "Couldn't remove that reference just now. Try again in a moment."
        ) from exc


def expert_knowledge_count(account_id: str, expert: str) -> int:
    """How many account-scoped references this account already has for an
    expert -- the cap the route enforces, so one account cannot stuff the
    prompt or turn the fetcher into an amplifier."""
    eng = _get_engine()
    if eng is None:
        return 0
    try:
        with Session(eng) as s:
            q = select(func.count()).select_from(ExpertKnowledge).where(
                ExpertKnowledge.scope == "account",
                ExpertKnowledge.account_id == str(account_id or ""),
                ExpertKnowledge.expert == str(expert or "").strip().lower())
            return int(s.scalar(q) or 0)
    except Exception as exc:  # noqa: BLE001
        log.info("db: expert_knowledge_count failed: %s", exc)
        return 0


def _knowledge_dict(row) -> dict:
    return {
        "id": row.id,
        "expert": row.expert,
        "url": row.url,
        "note": row.note,
        "distillate": row.distillate,
        "scope": row.scope,
        "account_id": row.account_id,
        "added_by": row.added_by,
        "added_at": row.added_at.isoformat() if row.added_at else "",
        "enabled": bool(row.enabled),
        "last_fetched": row.last_fetched.isoformat() if row.last_fetched else "",
        "fetch_error": row.fetch_error,
    }


# ===========================================================================
# infra: bounds on every connection to PostgreSQL
# ===========================================================================
# Only the TCP connect used to be bounded. Measured on PostgreSQL 16 through
# this engine: statement_timeout, lock_timeout and
# idle_in_transaction_session_timeout were all 0 in force, a pg_sleep(6) ran
# to the end, and one idle-in-transaction session holding nothing more than a
# read lock on ebay_accounts kept the boot's ALTER TABLE waiting for as long
# as it stayed open -- with _engine_lock held, so every other database caller
# waited behind it, and an unrelated reader queued behind the waiting ALTER.
#
# PostgreSQL only. SQLite rejects every libpq keyword and has none of these
# settings; it gets nothing from this section.

_SOCKET_BOUNDS = {
    "connect_timeout": 3,
    # A peer that has gone silent is noticed after about a minute rather than
    # the kernel's two hours of idle before the first keepalive...
    "keepalives": 1, "keepalives_idle": 30, "keepalives_interval": 10,
    "keepalives_count": 3,
    # ...and a write it never acknowledges is given up on after 20s.
    "tcp_user_timeout": 20000,
}
# The boot's DDL waits at most this long for a lock, and is not subject to
# the statement timeout (an index build on a large table may be long). A
# statement that times out is logged by _get_engine and retried next boot.
_BOOT_LOCK_TIMEOUT = "5s"
_TIMEOUT_NAMES = ("statement_timeout", "lock_timeout",
                  "idle_in_transaction_session_timeout")
_per_transaction_sql: Optional[str] = None
_timeouts_seen: dict = {}
# The largest value PostgreSQL takes for any of the three (an int of
# milliseconds, about 24 days). Past it the server refuses the setting, which
# on a direct host is every connection and on a pooled one every transaction.
_PG_TIMEOUT_MAX_MS = 2147483647


def _pg_timeouts() -> dict:
    """The three server-side timeouts, in milliseconds (0 switches one off).

    30s for a statement is far above anything this app runs on purpose; 10s
    for a lock; a minute idle inside a transaction, which no code path here
    does on purpose either. A value that is not a number costs its default,
    and one past what the server accepts ("inf" among them) is held to that
    ceiling: either would otherwise cost the database, not one knob.
    """
    def ms(name: str, default: int) -> int:
        return int(min(config.env_float(name, default), _PG_TIMEOUT_MAX_MS))

    return {
        "statement_timeout": ms("DB_STATEMENT_TIMEOUT_MS", 30000),
        "lock_timeout": ms("DB_LOCK_TIMEOUT_MS", 10000),
        "idle_in_transaction_session_timeout": ms("DB_IDLE_TX_TIMEOUT_MS",
                                                  60000),
    }


def _pooled(url: str) -> bool:
    """Whether `url` reaches the server through a connection pooler.

    A pooler (PgBouncer, which is what Neon's "-pooler" hosts are) may refuse
    the startup `options` outright, which would stop the app connecting at
    all, so a pooled endpoint gets the timeouts per transaction instead.
    DB_POOLED says so when the host name cannot (1/0)."""
    import os

    switch = os.getenv("DB_POOLED", "").strip().lower()
    if switch in ("1", "true", "yes", "on"):
        return True
    if switch in ("0", "false", "no", "off"):
        return False
    from sqlalchemy.engine import make_url

    try:
        return "-pooler" in (make_url(url).host or "")
    except Exception:  # noqa: BLE001 - not a URL we can read: assume direct
        return False


def _connect_args(url: str) -> dict:
    """libpq arguments for a PostgreSQL URL; nothing for anything else."""
    if not url.startswith("postgresql"):
        return {}
    args = dict(_SOCKET_BOUNDS)
    if not _pooled(url):
        options = " ".join(f"-c {name}={ms}"
                           for name, ms in _pg_timeouts().items())
        # connect_args replace a value the URL carries rather than add to
        # it, and Neon's routing parameter for clients without SNI travels
        # in `options` too: keep it.
        from sqlalchemy.engine import make_url

        existing = make_url(url).query.get("options")
        if isinstance(existing, tuple):
            existing = " ".join(existing)
        args["options"] = f"{existing} {options}" if existing else options
    return args


def _timeouts_sql() -> str:
    return "SELECT " + ", ".join(f"set_config('{name}', '{ms}', true)"
                                 for name, ms in _pg_timeouts().items())


def _timeouts_for_this_transaction(conn) -> None:
    """Engine "begin" hook for a pooled endpoint: the timeouts, for this
    transaction only (set_config(..., true) is SET LOCAL), so nothing is
    left behind on a server connection the pooler hands to someone else.
    One round trip per transaction."""
    conn.exec_driver_sql(_per_transaction_sql or _timeouts_sql())


def _bound_each_transaction(engine, url: str) -> None:
    global _per_transaction_sql
    if engine.dialect.name != "postgresql" or not _pooled(url):
        return
    from sqlalchemy import event

    _per_transaction_sql = _timeouts_sql()
    event.listen(engine, "begin", _timeouts_for_this_transaction)
    log.info("db: pooled endpoint: timeouts are set per transaction")


def _bound_boot_ddl(conn) -> None:
    """Inside one boot migration's transaction, on PostgreSQL: wait seconds,
    not for ever, for the table's lock, and never cut the statement short."""
    if conn.dialect.name != "postgresql":
        return
    conn.exec_driver_sql(
        f"SELECT set_config('lock_timeout', '{_BOOT_LOCK_TIMEOUT}', true), "
        "set_config('statement_timeout', '0', true)")


def _note_timeouts(engine) -> None:
    """Read back, once per boot, the timeouts an app connection really has.

    "Are the timeouts in force" is then answerable rather than assumed: a
    pooler can drop startup options without a word. Logged, and kept for
    /api/admin/diagnostics (timeouts_in_force)."""
    global _timeouts_seen
    seen: dict = {"dialect": engine.dialect.name,
                  **{name: None for name in _TIMEOUT_NAMES}}
    if engine.dialect.name == "postgresql":
        seen["pooled"] = _pooled(str(engine.url))
        try:
            with engine.connect() as conn:
                row = conn.exec_driver_sql(
                    "SELECT " + ", ".join(f"current_setting('{name}')"
                                          for name in _TIMEOUT_NAMES)).one()
            seen.update(zip(_TIMEOUT_NAMES, (str(v) for v in row)))
        except Exception as exc:  # noqa: BLE001 - a note, never a boot failure
            seen["error"] = type(exc).__name__
        log.info("db: timeouts in force: statement %s, lock %s, idle in "
                 "transaction %s%s", seen["statement_timeout"],
                 seen["lock_timeout"],
                 seen["idle_in_transaction_session_timeout"],
                 " (per transaction, pooled)" if seen.get("pooled") else "")
    _timeouts_seen = seen


def timeouts_in_force() -> dict:
    """What the last boot read back from the server (see _note_timeouts)."""
    return dict(_timeouts_seen) or {"dialect": None}


def _already_in_place(engine, stmt: str) -> bool:
    """On PostgreSQL, whether a boot statement has nothing left to do, as the
    catalog tells it -- which takes no lock on the table itself.

    Every boot re-applied every statement, and an ALTER TABLE takes the
    table's ACCESS EXCLUSIVE lock even when it then answers "already
    exists": so on every boot, one idle transaction holding a read lock on a
    table stalled the boot, and every query queued behind the ALTER. Now a
    statement whose column, width or index is already there is not sent at
    all; a statement this cannot read, or a catalog that cannot be asked,
    is sent as before. Its own short transaction, so that a failed look
    cannot poison the statement's."""
    if engine.dialect.name != "postgresql":
        return False
    import re

    table_column = ("SELECT data_type, character_maximum_length "
                    "FROM information_schema.columns WHERE table_schema = "
                    "current_schema() AND table_name = :t AND column_name = :c")
    try:
        with engine.connect() as conn:
            m = re.match(r"ALTER TABLE (\w+) ADD COLUMN (?:IF NOT EXISTS )?(\w+)\b",
                         stmt, re.I)
            if m:
                return conn.execute(text(table_column), {
                    "t": m[1].lower(), "c": m[2].lower()}).first() is not None
            m = re.match(r"ALTER TABLE (\w+) ALTER COLUMN (\w+) TYPE "
                         r"VARCHAR\((\d+)\)$", stmt, re.I)
            if m:
                row = conn.execute(text(table_column), {
                    "t": m[1].lower(), "c": m[2].lower()}).first()
                if row is None:
                    return False
                if row[0] == "text":
                    return True
                return (row[0] == "character varying" and row[1] is not None
                        and int(row[1]) >= int(m[3]))
            m = re.match(r"CREATE (?:UNIQUE )?INDEX IF NOT EXISTS (\w+) ON ",
                         stmt, re.I)
            if m:
                return conn.execute(text(
                    "SELECT 1 FROM pg_indexes WHERE schemaname = "
                    "current_schema() AND indexname = :i"),
                    {"i": m[1].lower()}).first() is not None
    except Exception:  # noqa: BLE001 - could not tell: send the statement
        return False
    return False


def oldest_owed_erasure() -> Optional[_dt.datetime]:
    """When the oldest erasure still owed was asked for, in UTC: a deleted
    account's photos (media_purges) or an eBay account-deletion notice not
    carried out yet (pending, or failed and waiting for somebody). None when
    nothing is owed or no database is configured.

    RAISES on a read failure, like the backlog counts: monitoring reads this
    to decide whether a promise has been kept waiting for a day, and an
    unreadable queue must not answer "nothing owed". Raises too while this
    process has not connected yet: it is read from a monitoring thread, which
    must never be the thing that builds the engine (main's status loop does
    that at boot)."""
    if not enabled():
        return None
    eng = _engine
    if eng is None or _initialized is not eng:
        raise StorageUnavailable("the database is not connected yet")
    with Session(eng) as s:
        stamps = [
            s.execute(select(func.min(MediaPurge.requested_at))).scalar(),
            s.execute(select(func.min(DeletionNotice.received_at))
                      .where(DeletionNotice.state.in_(("pending", "failed"))))
            .scalar(),
        ]
    # SQLite hands timezone-aware columns back naive; they were written in
    # UTC (_now), so that is what they mean.
    known = [t if t.tzinfo else t.replace(tzinfo=_dt.timezone.utc)
             for t in stamps if t is not None]
    return min(known) if known else None

# --- package oauth: connect results the app has redeemed -------------------

def spend_connect_result(jti: str, expires_at: _dt.datetime) -> bool:
    """Record that the app redeemed the connect result `jti`.

    True the first time, False when that id was already spent. Raises
    StorageUnavailable when the answer could not be written: a note whose
    spending cannot be recorded is not redeemed, or single use would last only
    as long as the database stayed up. With no database there are no accounts,
    so nobody could have got this far; that is reported the same way rather
    than waved through.
    """
    try:
        eng = _get_engine()
        if eng is None:
            raise RuntimeError("no database configured")
        with Session(eng) as s:
            # Expired notes are refused before they get here, so their rows
            # answer nothing any more. Cleared on the way in, which keeps the
            # table as small as the number of connects in the last few minutes.
            s.execute(delete(SpentConnectResult)
                      .where(SpentConnectResult.expires_at < _now()))
            s.add(SpentConnectResult(jti=str(jti)[:64], expires_at=expires_at))
            s.commit()
        return True
    except IntegrityError:
        return False
    except Exception as exc:  # noqa: BLE001 - re-raised as a typed failure
        log.warning(f"db: spend_connect_result failed: {exc}")
        raise StorageUnavailable(
            "Couldn't check that sign-in just now. Try again in a moment.") from exc

# --- ai-guard: AI consent and the AI usage meter (functions) ------------------

def _consent_dict(row) -> dict:
    return {
        "id": row.id,
        "user_id": row.user_id,
        "action": row.action,
        "version": row.version,
        "policy_rev": row.policy_rev,
        "recipients": list(row.recipients or []),
        "platform": row.platform or "",
        "build": row.build or "",
        "created_at": row.created_at.isoformat() if row.created_at else "",
    }


def _latest_consent_row(s, user_id: str):
    return s.execute(
        select(AiConsentEvent)
        .where(AiConsentEvent.user_id == user_id)
        .order_by(AiConsentEvent.created_at.desc(), AiConsentEvent.id.desc())
        .limit(1)).scalars().first()


def ai_consent_latest(user_id: str):
    """The account's latest AI consent event as a dict; None when it has
    none (or no database is configured); UNAVAILABLE when a database is
    configured but the read failed. Every gated request reads this, and the
    gate fails CLOSED on UNAVAILABLE: a blip must not read as consent."""
    try:
        eng = _get_engine()
        if eng is None:
            return None
        with Session(eng) as s:
            row = _latest_consent_row(s, str(user_id or ""))
            return _consent_dict(row) if row is not None else None
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: ai_consent_latest failed: {exc}")
        return UNAVAILABLE


def ai_consent_add(user_id: str, action: str, version: str, policy_rev: str,
                   recipients: Sequence[str], platform: str = "",
                   build: str = "") -> Optional[dict]:
    """Append one consent event for the account and return the account's
    latest event afterwards.

    Idempotent: when the latest event already says the same action for the
    same version and recipients, nothing is written and that event is
    returned. Serialised on the user's row, so two grants sent at once write
    one event. None when no database is configured. Raises
    StorageUnavailable when the event could not be written -- the seller
    must not be told an agreement or a withdrawal was recorded when it was
    not."""
    if action not in ("grant", "revoke"):
        raise ValueError(f"unknown consent action {action!r}")
    recipients = sorted({str(r)[:40] for r in recipients or ()})
    try:
        eng = _get_engine()
        if eng is None:
            return None
        with Session(eng) as s:
            s.get(User, str(user_id), with_for_update=True)
            latest = _latest_consent_row(s, str(user_id))
            if (latest is not None and latest.action == action
                    and latest.version == version
                    and sorted(latest.recipients or []) == recipients):
                out = _consent_dict(latest)
                s.commit()
                return out
            row = AiConsentEvent(
                id=_uuid.uuid4().hex, user_id=str(user_id), action=action,
                version=str(version)[:40], policy_rev=str(policy_rev)[:16],
                recipients=recipients, platform=str(platform or "")[:16],
                build=str(build or "")[:40], created_at=_now())
            # Two events in the same instant would sort by id; keep the
            # newest strictly later than whatever stands now.
            if latest is not None and latest.created_at is not None:
                prior = latest.created_at
                if prior.tzinfo is None:
                    prior = prior.replace(tzinfo=_dt.timezone.utc)
                if row.created_at <= prior:
                    row.created_at = prior + _dt.timedelta(microseconds=1)
            s.add(row)
            s.commit()
            return _consent_dict(row)
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: ai_consent_add failed: {exc}")
        raise StorageUnavailable(
            "Couldn't save your AI choice just now. Try again in a moment."
        ) from exc


def ai_consent_history(user_id: str, limit: int = 20) -> list[dict]:
    """The account's consent events, newest first. [] with no database.
    RAISES StorageUnavailable when a configured database would not answer:
    an empty record reads as "this seller never agreed to anything"."""
    try:
        eng = _get_engine()
        if eng is None:
            return []
        with Session(eng) as s:
            rows = s.execute(
                select(AiConsentEvent)
                .where(AiConsentEvent.user_id == str(user_id or ""))
                .order_by(AiConsentEvent.created_at.desc(),
                          AiConsentEvent.id.desc())
                .limit(max(1, int(limit)))).scalars().all()
            return [_consent_dict(r) for r in rows]
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: ai_consent_history failed: {exc}")
        raise StorageUnavailable(
            "Couldn't read your AI choices just now. Try again in a moment."
        ) from exc


def _ai_forget_account(s, user_id: str) -> None:
    """In the caller's open transaction: delete the account's AI consent
    events and its own usage counters. For delete_user, which must erase
    everything keyed to the person in one commit."""
    s.execute(delete(AiConsentEvent).where(
        AiConsentEvent.user_id == str(user_id)))
    s.execute(delete(AiUsage).where(AiUsage.scope == f"u:{user_id}"))


def ai_forget_account(user_id: str) -> bool:
    """_ai_forget_account in a transaction of its own. False on failure."""
    try:
        eng = _get_engine()
        if eng is None:
            return True
        with Session(eng) as s:
            _ai_forget_account(s, str(user_id))
            s.commit()
            return True
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: ai_forget_account failed: {exc}")
        return False


def ai_usage_add(scope: str, period: str, kind: str, units: int = 0,
                 micros: int = 0, cap_units: Optional[int] = None,
                 cap_micros: Optional[int] = None) -> Optional[dict]:
    """Count `units` (and `micros`, millionths of a dollar) on one row,
    atomically: {"ok", "units", "micros"} after the change.

    With `cap_units` or `cap_micros` the row may not pass it: {"ok": False}
    and nothing counted when this would. Row-locked, so two callers cannot
    both squeeze under a cap. {"ok": True, ...zeros} when no database is
    configured; None on a database error (the caller decides whether that
    fails open)."""
    key = (str(scope)[:80], str(period)[:10], str(kind)[:24])
    units, micros = int(units or 0), int(micros or 0)
    try:
        eng = _get_engine()
        if eng is None:
            return {"ok": True, "units": 0, "micros": 0}
        with Session(eng) as s:
            row = s.get(AiUsage, key, with_for_update=True)
            if row is None:
                row = AiUsage(scope=key[0], period=key[1], kind=key[2],
                              units=0, micros=0, updated_at=_now())
                s.add(row)
                try:
                    s.flush()
                except IntegrityError:
                    s.rollback()
                    row = s.get(AiUsage, key, with_for_update=True)
                    if row is None:
                        raise
            have_units, have_micros = int(row.units or 0), int(row.micros or 0)
            if ((cap_units is not None and units > 0
                 and have_units + units > cap_units)
                    or (cap_micros is not None and micros > 0
                        and have_micros + micros > cap_micros)):
                s.commit()
                return {"ok": False, "units": have_units, "micros": have_micros}
            row.units = max(0, have_units + units)
            row.micros = max(0, have_micros + micros)
            row.updated_at = _now()
            s.commit()
            return {"ok": True, "units": int(row.units),
                    "micros": int(row.micros)}
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: ai_usage_add failed: {exc}")
        return None


def ai_usage(period: str, scope: str = "app") -> Optional[list[dict]]:
    """Every kind counted for (scope, period): [{kind, units, micros}].
    [] with no database; None on a database error."""
    try:
        eng = _get_engine()
        if eng is None:
            return []
        with Session(eng) as s:
            rows = s.execute(select(AiUsage).where(
                AiUsage.scope == str(scope), AiUsage.period == str(period))
                .order_by(AiUsage.kind)).scalars().all()
            return [{"kind": r.kind, "units": int(r.units or 0),
                     "micros": int(r.micros or 0)} for r in rows]
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: ai_usage failed: {exc}")
        return None


# ---------------------------------------------------------------------------
# Listing writes: owner refusal and revisions (consistency).
# ---------------------------------------------------------------------------

class RevisionConflict:
    """mutate_listing_data's answer when the row moved past `expect_rev`.

    Falsy, so a caller's `if not data` still reads "did not land"; it is not
    None, so a caller that passed `expect_rev` can tell "somebody wrote
    since your copy" (answer 409 with `record`) from a failure (503) or a
    missing row (404)."""

    __slots__ = ("record",)

    def __init__(self, record: dict):
        self.record = record

    def __bool__(self) -> bool:
        return False

    @property
    def rev(self) -> int:
        return int((self.record or {}).get("rev") or 0)

    def __repr__(self) -> str:
        return f"RevisionConflict(rev={self.rev})"


class _Persisted(dict):
    """A persisted listing document that also says which revision and stamp
    it was persisted at. Still the plain dict every caller expects."""

    def __init__(self, data: dict, rev: int, updated_at: Optional[str]):
        super().__init__(data)
        self.rev = rev
        self.updated_at = updated_at


def _stamp_text(rec: ListingRecord) -> Optional[str]:
    return rec.updated_at.isoformat() if rec.updated_at else None


def _owned_by_someone_else(rec: ListingRecord, user_id: Optional[str]) -> bool:
    """True when the write names a seller and the row belongs to another."""
    return (user_id is not None and rec.user_id is not None
            and rec.user_id != user_id)


def _refused_for_owner(writer: str, listing_id: str) -> None:
    # The id only: never the document, and never either seller's id.
    log.warning("db: %s refused a write to listing %s: it belongs to "
                "another seller", writer, listing_id)


def record_session_owner(session_id: str, user_id: Optional[str]) -> bool:
    """Record that `session_id` is `user_id`'s (see SessionOwner). Never moves
    an id another account already holds, and records nothing for a
    logged-out caller. True when the id is this account's afterwards."""
    if not session_id or not user_id:
        return False
    try:
        eng = _get_engine()
        if eng is None:
            return False
        with Session(eng) as s:
            row = s.get(SessionOwner, session_id)
            if row is not None:
                return row.user_id == user_id
            s.add(SessionOwner(session_id=session_id, user_id=user_id,
                               created_at=_now()))
            s.commit()
            return True
    except Exception as exc:  # noqa: BLE001 - two first writers: one wins
        log.warning(f"db: record_session_owner failed: {exc}")
        return False


def session_owner(session_id: str):
    """The account `session_id` was recorded for: its user id, None when
    nobody was recorded (or there is no database), UNAVAILABLE when a
    database is configured but the read failed -- the owner check fails
    closed on that, as it does for the listing row."""
    try:
        eng = _get_engine()
        if eng is None:
            return None
        with Session(eng) as s:
            row = s.get(SessionOwner, session_id)
            return row.user_id if row is not None else None
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: session_owner failed: {exc}")
        return UNAVAILABLE


def forget_session_owners(user_id: str) -> int:
    """Remove every id recorded for `user_id` (an account being deleted).
    Returns how many went; 0 with no database or on a failure."""
    if not user_id:
        return 0
    try:
        eng = _get_engine()
        if eng is None:
            return 0
        with Session(eng) as s:
            gone = s.execute(delete(SessionOwner)
                             .where(SessionOwner.user_id == user_id)).rowcount
            s.commit()
            return int(gone or 0)
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: forget_session_owners failed: {exc}")
        return 0


# ---------------------------------------------------------------------------
# Publish attempts (publish): see PublishAttempt.
# ---------------------------------------------------------------------------

# The states a create can be in that still need an answer: on the wire, or
# sent and never answered for. At most one per listing per marketplace.
OPEN_ATTEMPT_STATES = ("pending", "unknown")
ATTEMPT_STATES = ("pending", "confirmed", "failed", "unknown")

_ATTEMPT_UNREADABLE = ("We couldn't check this listing's last publish just "
                       "now, so nothing was sent. Try again in a moment.")


def _aware(value: Optional[_dt.datetime]) -> Optional[_dt.datetime]:
    """SQLite hands timestamps back without a zone; they were written UTC."""
    if value is not None and value.tzinfo is None:
        return value.replace(tzinfo=_dt.timezone.utc)
    return value


def _attempt_record(row: PublishAttempt) -> dict:
    started, updated = _aware(row.started_at), _aware(row.updated_at)
    return {
        "id": row.id, "listing_id": row.listing_id, "user_id": row.user_id,
        "marketplace": row.marketplace, "operation": row.operation,
        "client_key": row.client_key, "remote_key": row.remote_key or "",
        "state": row.state, "remote_id": row.remote_id or "",
        "result": copy.deepcopy(row.result) if row.result else None,
        "error": row.error or "",
        "started_at": started.isoformat() if started else "",
        "updated_at": updated.isoformat() if updated else "",
    }


def _open_attempt_row(s: Session, listing_id: str, marketplace: str):
    return s.execute(
        select(PublishAttempt)
        .where(PublishAttempt.listing_id == listing_id,
               PublishAttempt.marketplace == marketplace,
               PublishAttempt.state.in_(OPEN_ATTEMPT_STATES))
        .limit(1)).scalar_one_or_none()


def _keyed_attempt_row(s: Session, listing_id: str, marketplace: str,
                       client_key: str):
    return s.execute(
        select(PublishAttempt)
        .where(PublishAttempt.listing_id == listing_id,
               PublishAttempt.marketplace == marketplace,
               PublishAttempt.client_key == client_key)
        .limit(1)).scalar_one_or_none()


def begin_publish_attempt(listing_id: str, user_id: Optional[str],
                          marketplace: str, *, operation: str,
                          client_key: str, remote_key: str = ""):
    """Write down that a create is about to be sent, before it is.

    ("opened", attempt)  recorded as pending: send it.
    ("replay", attempt)  this client key was already used for this listing on
                         this marketplace: that attempt, and nothing new. A
                         FAILED attempt under the same key is the exception:
                         nothing was made, so it is reopened and answered
                         "opened".
    ("busy", attempt)    another create for this listing is still open
                         (pending or unknown): that one.
    None                 no database: there is no ledger, and the caller
                         does what it did before there was one.

    RAISES StorageUnavailable when the ledger could not be written. Nothing
    has been sent yet, so refusing costs a retry; sending with no record of
    it is the thing this table exists to stop.
    """
    try:
        eng = _get_engine()
        if eng is None:
            return None
        now = _now()
        with Session(eng) as s:
            prior = _keyed_attempt_row(s, listing_id, marketplace, client_key)
            if prior is not None and prior.state != "failed":
                return "replay", _attempt_record(prior)
            busy = _open_attempt_row(s, listing_id, marketplace)
            if busy is not None:
                return "busy", _attempt_record(busy)
            if prior is None:
                prior = PublishAttempt(
                    id=_uuid.uuid4().hex, listing_id=listing_id,
                    user_id=user_id, marketplace=marketplace,
                    client_key=client_key)
                s.add(prior)
            prior.operation = operation
            prior.remote_key = remote_key or ""
            prior.state = "pending"
            prior.remote_id = ""
            prior.result = None
            prior.error = ""
            prior.started_at = now
            prior.updated_at = now
            try:
                s.commit()
            except IntegrityError:
                # Another process opened one, or used this key, between the
                # read above and this write: the indexes decided, and its
                # attempt is the answer.
                s.rollback()
                taken = (_open_attempt_row(s, listing_id, marketplace)
                         or _keyed_attempt_row(s, listing_id, marketplace,
                                               client_key))
                if taken is None:
                    raise
                verdict = "replay" if taken.client_key == client_key else "busy"
                return verdict, _attempt_record(taken)
            return "opened", _attempt_record(prior)
    except Exception as exc:  # noqa: BLE001 - see the docstring
        log.warning(f"db: begin_publish_attempt failed: {exc}")
        raise StorageUnavailable(_ATTEMPT_UNREADABLE) from exc


def settle_publish_attempt(attempt_id: str, state: str, *, remote_id: str = "",
                           error: str = "", only_from: Sequence[str] = ()) -> bool:
    """Move an attempt to `state` ("confirmed" | "failed" | "unknown"),
    recording the marketplace's listing id and why it failed when there is
    one. `only_from`, when given, is the states it may be moved out of: a
    check that found the listing must not overwrite a seller who settled it
    a moment earlier. True when the row moved."""
    if state not in ATTEMPT_STATES or not attempt_id:
        return False
    try:
        eng = _get_engine()
        if eng is None:
            return False
        with Session(eng) as s:
            row = s.get(PublishAttempt, attempt_id)
            if row is None or (only_from and row.state not in only_from):
                return False
            row.state = state
            if remote_id:
                row.remote_id = str(remote_id)[:64]
            if error or state != "failed":
                row.error = (error or "")[:300]
            row.updated_at = _now()
            s.commit()
            return True
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: settle_publish_attempt failed: {exc}")
        return False


def record_publish_answer(attempt_id: str, answer: dict) -> bool:
    """Keep the answer a publish gave, so the same key asked again gets the
    same answer without anything being sent. True when it was kept."""
    if not attempt_id:
        return False
    try:
        eng = _get_engine()
        if eng is None:
            return False
        with Session(eng) as s:
            row = s.get(PublishAttempt, attempt_id)
            if row is None:
                return False
            row.result = copy.deepcopy(answer)
            row.updated_at = _now()
            s.commit()
            return True
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: record_publish_answer failed: {exc}")
        return False


def open_publish_attempt(listing_id: str, marketplace: str) -> Optional[dict]:
    """The listing's open (pending or unknown) create on `marketplace`, or
    None. RAISES on a read failure: this is the read a publish decides
    "may I send a create?" from, and None would say yes."""
    try:
        eng = _get_engine()
        if eng is None:
            return None
        with Session(eng) as s:
            row = _open_attempt_row(s, listing_id, marketplace)
            return _attempt_record(row) if row is not None else None
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: open_publish_attempt failed: {exc}")
        raise StorageUnavailable(_ATTEMPT_UNREADABLE) from exc


def get_publish_attempt(listing_id: str, marketplace: str,
                        client_key: str) -> Optional[dict]:
    """The attempt this client key opened, or None. RAISES on a read
    failure: None would let a repeated request be sent as a new one."""
    if not client_key:
        return None
    try:
        eng = _get_engine()
        if eng is None:
            return None
        with Session(eng) as s:
            row = _keyed_attempt_row(s, listing_id, marketplace, client_key)
            return _attempt_record(row) if row is not None else None
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: get_publish_attempt failed: {exc}")
        raise StorageUnavailable(_ATTEMPT_UNREADABLE) from exc


def publish_attempts_for(listing_id: str, limit: int = 20) -> list[dict]:
    """The listing's attempts, newest first. RAISES on a read failure: an
    empty list would tell the seller nothing is in doubt."""
    try:
        eng = _get_engine()
        if eng is None:
            return []
        with Session(eng) as s:
            rows = s.execute(
                select(PublishAttempt)
                .where(PublishAttempt.listing_id == listing_id)
                .order_by(PublishAttempt.started_at.desc(), PublishAttempt.id)
                .limit(max(1, min(int(limit), 100)))).scalars().all()
            return [_attempt_record(r) for r in rows]
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: publish_attempts_for failed: {exc}")
        raise StorageUnavailable(_ATTEMPT_UNREADABLE) from exc


def sweep_stale_publish_attempts(older_than_s: float) -> list[dict]:
    """Every pending attempt started more than `older_than_s` ago becomes
    unknown, and is returned. A pending row that old belongs to a process
    that is gone: the create may or may not have reached the marketplace."""
    try:
        eng = _get_engine()
        if eng is None:
            return []
        cutoff = _now() - _dt.timedelta(seconds=max(0.0, float(older_than_s)))
        with Session(eng) as s:
            rows = s.execute(
                select(PublishAttempt)
                .where(PublishAttempt.state == "pending",
                       PublishAttempt.started_at < cutoff)).scalars().all()
            now = _now()
            for row in rows:
                row.state = "unknown"
                row.updated_at = now
            s.commit()
            return [_attempt_record(r) for r in rows]
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: sweep_stale_publish_attempts failed: {exc}")
        return []


def forget_publish_attempts(user_id: str) -> int:
    """Remove every attempt recorded for `user_id` (an account being
    deleted). Returns how many went; 0 with no database or on a failure."""
    if not user_id:
        return 0
    try:
        eng = _get_engine()
        if eng is None:
            return 0
        with Session(eng) as s:
            gone = s.execute(delete(PublishAttempt)
                             .where(PublishAttempt.user_id == user_id)).rowcount
            s.commit()
            return int(gone or 0)
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: forget_publish_attempts failed: {exc}")
        return 0


# --- media pipeline: the erasure queue's schedule and its alarm -------------
# (package media-pipeline. The queue tables are DeletionNotice and MediaPurge
# above; services/deletion_queue.py is the pass that drains them.)

def _iso_utc(value) -> Optional[str]:
    """A stored timestamp as ISO-8601 in UTC, or None. SQLite hands back the
    UTC wall time without its zone, Postgres with it; both read the same."""
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=_dt.timezone.utc)
    return value.isoformat()


def erasure_retry_delay(attempts: int,
                        jitter: Optional[float] = None) -> _dt.timedelta:
    """How long an erasure that has failed `attempts` times waits before its
    next try: ERASURE_RETRY_FIRST_MINUTES (15) after the first failure,
    doubling, never more than ERASURE_RETRY_MAX_HOURS (24). Never infinite:
    nothing else remembers these objects, so a purge that stops being tried
    is a purge that never happens.

    Up to half is taken off at random (`jitter` in [0, 1] picks where; 1 is
    the full delay), so a crowd of rows that failed together in one outage
    does not come due again in the same second.
    """
    import random

    first = _dt.timedelta(minutes=max(1, int(config.ERASURE_RETRY_FIRST_MINUTES)))
    cap = _dt.timedelta(hours=max(1, int(config.ERASURE_RETRY_MAX_HOURS)))
    doublings = min(max(int(attempts or 1), 1) - 1, 30)
    full = min(first * (2 ** doublings), cap)
    if jitter is None:
        jitter = random.random()
    return full * (0.5 + 0.5 * min(1.0, max(0.0, float(jitter))))


def make_erasures_due() -> int:
    """Bring every erasure that is waiting out a retry delay forward to now.
    Boot and the operator's "run now" call it: both mean "try everything",
    and a deploy is often the fix the waiting rows were waiting for.
    Returns how many rows moved. RAISES StorageUnavailable."""
    try:
        eng = _get_engine()
        if eng is None:
            return 0
        with Session(eng) as s:
            moved = s.execute(
                update(MediaPurge).where(MediaPurge.next_attempt_at.is_not(None))
                .values(next_attempt_at=None)).rowcount or 0
            moved += s.execute(
                update(DeletionNotice)
                .where(DeletionNotice.state.in_(("pending", "failed")),
                       DeletionNotice.next_attempt_at.is_not(None))
                .values(next_attempt_at=None)).rowcount or 0
            s.commit()
            return int(moved)
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: make_erasures_due failed: {exc}")
        raise StorageUnavailable("could not bring the erasure queue forward") from exc


def erasure_overdue(hours: int = 24) -> dict:
    """The erasures that have waited longer than `hours`: how many of each
    kind, and when the oldest of them was asked for (None when nothing is
    overdue). RAISES StorageUnavailable: zero overdue is a clean bill on a
    promise made to somebody, and a failed read must not be able to say it.
    """
    try:
        eng = _get_engine()
        if eng is None:
            return {"media_purges": 0, "deletion_notices": 0,
                    "oldest_requested_at": None}
        cutoff = _now() - _dt.timedelta(hours=max(1, int(hours)))
        owed_notice = (DeletionNotice.state.in_(("pending", "failed")),
                       DeletionNotice.received_at < cutoff)
        with Session(eng) as s:
            media, oldest_media = s.execute(
                select(func.count(), func.min(MediaPurge.requested_at))
                .where(MediaPurge.requested_at < cutoff)).one()
            notices, oldest_notice = s.execute(
                select(func.count(), func.min(DeletionNotice.received_at))
                .where(*owed_notice)).one()
        oldest = [t if t.tzinfo else t.replace(tzinfo=_dt.timezone.utc)
                  for t in (oldest_media, oldest_notice) if t is not None]
        return {"media_purges": int(media or 0),
                "deletion_notices": int(notices or 0),
                "oldest_requested_at": _iso_utc(min(oldest)) if oldest else None}
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: erasure_overdue failed: {exc}")
        raise StorageUnavailable("could not read how long the erasures have waited") from exc


# The rest of the media pipeline's section: what an account deletion reaches
# beyond the tables above, the queue's housekeeping, and the reads other
# modules use instead of this module's private engine and models.

# Tables other packages keep per account. Named, not imported: each arrives
# with its own package at the merge, and delete_user has to reach it without
# either package editing the other's lines. A name this build's schema does
# not have is skipped.
#
# session_owners (package consistency) records who an upload session belongs
# to before its first listing row exists. Those sessions hold photos -- an
# unsaved upload's originals, GPS and all -- that no listing row names, so
# their ids are queued for erasure with the account's listings before the
# rows go (see _erase_account_extras).
#
# publish_attempts (package publish) is the record of each create sent to a
# marketplace for one of the account's listings; the listings are gone with
# the account, and so is the record.
#
# The AI-consent record and the AI usage counters (package ai-guard) are
# erased by _ai_forget_account, which delete_user calls next to this seam:
# the counters are keyed by scope ("u:<id>"), not by a user_id column.
# password_resets (package auth-limits) needs no entry: that package gives
# it its own line in delete_user.
_UPLOAD_OWNER_TABLE = "session_owners"
_ACCOUNT_TABLES_ELSEWHERE: tuple[str, ...] = (_UPLOAD_OWNER_TABLE,
                                              "publish_attempts")


def _erase_account_extras(session, user_id: str,
                          listing_ids: list[str]) -> list[str]:
    """Inside delete_user's transaction: queue the account's unsaved uploads
    for erasure and clear the other packages' per-account rows. Returns the
    upload session ids queued.

    An upload session that a listing row still names is someone else's
    listing (the account's own rows are already gone by now), so its photos
    are never queued from here. Raises, like the rest of delete_user: a
    deletion that cannot record what it owes does not happen."""
    tables = Base.metadata.tables
    queued: list[str] = []
    owners = tables.get(_UPLOAD_OWNER_TABLE)
    if (owners is not None and "user_id" in owners.c
            and "session_id" in owners.c):
        held = set(listing_ids)
        sessions = [sid for sid in session.execute(
            select(owners.c.session_id).where(owners.c.user_id == user_id)
        ).scalars().all() if sid and sid not in held]
        for start in range(0, len(sessions), _PURGE_BATCH):
            batch = sessions[start:start + _PURGE_BATCH]
            listed = set(session.execute(
                select(ListingRecord.id).where(ListingRecord.id.in_(batch))
            ).scalars().all())
            queued.extend(sid for sid in batch if sid not in listed)
        if queued:
            _queue_media_purges(session, user_id, queued)
    for name in _ACCOUNT_TABLES_ELSEWHERE:
        table = tables.get(name)
        if table is not None and "user_id" in table.c:
            session.execute(delete(table).where(table.c.user_id == user_id))
    return queued


def queue_media_purges(listing_ids: list[str], user_id: str = "") -> int:
    """Record that these sessions' photos are owed an erasure, so the
    deletion queue's strict, retried pass owns them. Returns how many were
    queued. RAISES StorageUnavailable: the caller is about to forget the
    objects, and must not do so unless this landed.

    For the orphan sweep (an abandoned upload's bucket copy, which no row
    names once its directory is gone) and anything else that removes the
    last record of stored photos. A row already queued is re-armed."""
    ids = sorted({str(i) for i in listing_ids if i})
    if not ids:
        return 0
    try:
        eng = _get_engine()
        if eng is None:
            return 0
        with Session(eng) as s:
            _queue_media_purges(s, user_id or "", ids)
            s.commit()
        return len(ids)
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: queue_media_purges failed: {exc}")
        raise StorageUnavailable("could not record the photos still owed an "
                                 "erasure") from exc


def media_purge_pending(listing_id: str) -> bool:
    """Whether this session's photos are owed an erasure (an account that
    was deleted, an upload that was abandoned). False with no database.
    RAISES StorageUnavailable: the media routes refuse to serve rather than
    guess when they cannot tell."""
    if not listing_id:
        return False
    try:
        eng = _get_engine()
        if eng is None:
            return False
        with Session(eng) as s:
            return s.get(MediaPurge, listing_id) is not None
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: media_purge_pending failed: {exc}")
        raise StorageUnavailable("could not read the erasure queue") from exc


# How many finished notices one prune statement removes. A batch, so the
# first prune after this ships (a backlog of every notice eBay ever sent)
# never holds one long delete on a table the notice endpoint writes to.
_NOTICE_PRUNE_BATCH = 500


def prune_deletion_notices(days: int) -> int:
    """Remove eBay deletion notices finished more than `days` ago. Returns
    how many went. RAISES StorageUnavailable.

    Only `done` and `no_match`: a notice still pending or failed is a promise
    not yet kept, at any age. A redelivery of a pruned notice is recorded
    afresh and carried out again, which is harmless: the purge is idempotent
    and finds nothing left to erase."""
    if days <= 0:
        return 0
    try:
        eng = _get_engine()
        if eng is None:
            return 0
        cutoff = _now() - _dt.timedelta(days=int(days))
        gone = 0
        with Session(eng) as s:
            while True:
                ids = s.execute(
                    select(DeletionNotice.notification_id)
                    .where(DeletionNotice.state.in_(("done", "no_match")),
                           DeletionNotice.completed_at.is_not(None),
                           DeletionNotice.completed_at < cutoff)
                    .limit(_NOTICE_PRUNE_BATCH)).scalars().all()
                if not ids:
                    return gone
                s.execute(delete(DeletionNotice)
                          .where(DeletionNotice.notification_id.in_(ids)))
                s.commit()
                gone += len(ids)
                if len(ids) < _NOTICE_PRUNE_BATCH:
                    return gone
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: prune_deletion_notices failed: {exc}")
        raise StorageUnavailable("could not prune the finished deletion "
                                 "notices") from exc


def owed_refund_state(user_id: str, entry_id: str) -> str:
    """What the ledger says about a refund that could not be paid.

    "payable": the spend is there and has not all come back, so the failure
    was the write and the debt stands. "already_settled": everything the
    spend cost has been given back. "gone": no such spend for this account
    (deleted with the account, or never its own). "unavailable": there is no
    database to ask.

    RAISES StorageUnavailable when the ledger could not be read. Only an
    answer from the ledger itself may write a debt off: calling a transient
    failure "gone" would drop money a seller is owed."""
    try:
        eng = _get_engine()
        if eng is None:
            return "unavailable"
        with Session(eng) as s:
            entry = s.get(TokenLedger, entry_id)
            if (entry is None or entry.kind != "spend"
                    or entry.user_id != user_id):
                return "gone"
            total = (entry.free_part or 0) + (entry.paid_part or 0)
            # The same sum token_refund clamps against.
            back = int(s.execute(
                select(func.coalesce(func.sum(TokenLedger.tokens), 0))
                .where(TokenLedger.kind == "refund",
                       TokenLedger.user_id == user_id,
                       or_(TokenLedger.ref == entry_id,
                           TokenLedger.ref.like(f"{entry_id}:%")))
            ).scalar() or 0)
            return "already_settled" if back >= total else "payable"
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: owed_refund_state failed: {exc}")
        raise StorageUnavailable("could not read the token ledger") from exc


def count_listing_videos(user_id: str) -> int:
    """How many videos this account keeps, Shop Mode scans left out as
    count_listings leaves them out: the number an account's video limit
    (services/workload.storage_refusal) is checked against.

    A video lives in its listing's `videos` list, so only that member of each
    row comes back, not the whole document. Only entries with a `file` are
    counted: those are the videos this app stores, on the volume and in the
    bucket. A video imported from eBay has no file here (we never held its
    bytes) and costs nothing to keep; counting it showed an importing
    seller videos the app does not hold and, once uploads ask the limit,
    would refuse their first real upload for videos that live on eBay.

    0 with no database configured, the same rule as count_listings. RAISES
    StorageUnavailable when the rows could not be read: a count invented as
    zero would let an account past its limit."""
    try:
        eng = _get_engine()
        if eng is None:
            return 0
        with Session(eng) as s:
            rows = s.execute(
                select(ListingRecord.data["videos"])
                .where(ListingRecord.user_id == user_id,
                       ListingRecord.status != SCANNED)).scalars()
            return sum(1 for videos in rows if isinstance(videos, list)
                       for v in videos
                       if isinstance(v, dict) and str(v.get("file") or "").strip())
    except Exception as exc:  # noqa: BLE001
        log.warning(f"db: count_listing_videos failed: {exc}")
        raise StorageUnavailable("could not count this account's videos") from exc
