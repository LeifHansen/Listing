"""Status store for the background jobs the client polls.

Bulk uploads and async identifies both run in a worker thread while the browser
polls ``/api/bulk/status/{job_id}``. The status lives in memory, mirrored to a
small file per job so that a restart leaves an ANSWER rather than a hole.

That mirror is the whole point of this module. The status dict used to be
process memory alone, so a machine that went away mid-batch (an OOM-kill during
background removal, a deploy) took the job with it: every later poll 404'd, and
the client had no way to tell an interrupted batch from a mistyped id — it sat
on a progress bar frozen at the photo the batch died on, waiting for a job that
no longer existed. A mirrored job comes back from a restart marked finished,
carrying the phase and count it stopped at.

The mirror is deliberately NOT a resume log: it holds status only, never the
drafted items or the identify result. Those are saved as listings as they are
produced and survive on their own, and re-writing a 250-photo batch's payload
on every progress tick would churn megabytes through the volume for data
nothing reads back.
"""
from __future__ import annotations

import itertools
import json
import os
import threading
import time
from pathlib import Path
from typing import Callable, Optional

from .. import config, storage
from ..config import log

_JOBS: dict[str, dict] = {}
# job id -> (revision, serialized body). Clients poll every 1.5s and a 30-item
# batch is a ~1MB dict, so the JSON is built once per CHANGE rather than once
# per poll — this runs on the same shared CPUs as photo inference.
_SNAPSHOTS: dict[str, tuple[int, str]] = {}
# Same cache for the items-free body the app shell polls (see brief_json).
_BRIEFS: dict[str, tuple[int, str]] = {}
_LOCK = threading.Lock()

# Mirror writes happen outside _LOCK, so two of one job can land out of order
# -- a progress tick snapshotted before the seller pressed Stop, renamed into
# place after the stop, put back a mirror the next boot would resume. Each
# snapshot takes a number under _LOCK, and a write older than the newest one
# already in place is dropped. Only the rename is under this lock; the slow
# part, writing the temp file, is not.
_SEQ = itertools.count(1)
_WRITTEN: dict[str, int] = {}
_MIRROR_LOCK = threading.Lock()

# Bound the in-memory store. An identify runs as a job on EVERY upload, so
# without eviction this dict would grow monotonically until restart.
JOBS_MAX = 200
# The fields worth mirroring: enough to explain how a job ended, and the owner
# so the privacy rule survives the restart too.
MIRROR_FIELDS = (
    "id", "kind", "phase", "done", "error", "current", "total_items",
    "total_photos", "bg_error", "bg_failed", "tokens_exhausted", "_uid",
    # Stopped on purpose. Mirrored so a restart can tell a batch the seller
    # called off from one the machine took away — the first must never be
    # picked back up (see main._resume_interrupted_batches).
    "cancelled", "_cancel",
    # What a restart needs to pick a photo batch back up: where the uploaded
    # originals live, whether the seller asked for cutouts, and how many times
    # we have already tried. See main._resume_interrupted_batches.
    "_staging_id", "_strip_bg", "_resumes",
    # How many of those restarts were deploys rather than crashes, which do
    # not spend `_resumes` (bounded on their own; see note_clean_stop).
    "_clean_stops",
    # What a restart needs to pick a batch back up while it is DRAFTING: the
    # grouping and the photo order it was working from, every item finished
    # so far (a saved listing — never drafted or billed again), and the one
    # in flight, named before its AI is charged for. Ids and titles only,
    # never the drafts themselves, so a 250-photo batch's mirror stays a few
    # KB. See main._resume_interrupted_batches.
    "_names", "_groups", "_done", "_inflight",
    # What a restart needs to pick a CROSSPOST back up: which listings it was
    # given and whether they were going to Etsy as drafts or live. The one it
    # was sending when the process died is in `_inflight`, and is reported as
    # unknown rather than sent again — see main._resume_interrupted_crossposts.
    # `_queue` is each listing's reviewed Etsy fields and title: without them
    # a resumed run sent the rest with no category and no attestations.
    "_ids", "_mode", "_queue",
    # The guidance step (phase "awaiting_notes"): the session a paused SINGLE
    # upload belongs to, and the per-item text a paused batch has already been
    # handed. A batch waiting on the seller has no worker holding either, so
    # the mirror is the only place they live between the pause and the answer
    # — and a deploy in that window is the ordinary case, not the rare one.
    "_session_id", "_item_notes",
    # What Google image search said about each item at the guidance step,
    # keyed by the item's `key`. Mirrored because each answer was a paid
    # search the seller may already have read and approved: a deploy during
    # the pause must put the same answers back on the cards, and a deploy
    # during drafting must still draft from them. See main._start_google_lookups.
    "google", "google_enabled",
    # "device" when the seller's own phone or browser takes the backgrounds
    # off this batch's photos: a resume, or a split of a paused upload into a
    # batch, has to keep asking for that rather than for nothing.
    "_cutout",
    # AI charges this job took UP FRONT and has not yet earned. See `update`
    # for the invariant, and main._settle_interrupted_jobs for who reads them.
    "_refunds",
)
# Mirrors are a few hundred bytes each and only ever read at startup, so that
# is where they're pruned — by age, then by count. A machine that never
# restarts never prunes, which at this size beats scanning a directory on the
# upload path.
MIRROR_TTL = 7 * 86400
MIRROR_MAX = 500

# The phase of a job that has stopped to ask the seller something and has no
# worker of its own (the guidance step -- see main._AWAITING_NOTES). It lives
# here, with the mirror fields, because both the status this module serves and
# the restart message it writes have to know that this phase means "waiting on
# a person", not "waiting on the machine".
AWAITING_NOTES = "awaiting_notes"


def _mirror_dir() -> Path:
    # Resolved per call, not at import: config.DATA_DIR is reloadable (tests),
    # and this must never be captured against a stale data root.
    return config.DATA_DIR / "jobs"


def _mirror_path(job_id: str) -> Path:
    return _mirror_dir() / f"{storage.safe_session_name(job_id)}.json"


def _write_mirror(job_id: str, record: dict, seq: int = 0) -> None:
    """Write one job's mirror. Best-effort and never raises — a batch must not
    fail because the volume is full or read-only. The write is atomic: progress
    ticks arrive from several worker threads at once, and a half-written file
    would come back from a restart as an unreadable record. `seq` is the
    snapshot's number (see _SEQ): an older one than is already on disk is
    dropped rather than written over it."""
    try:
        _mirror_dir().mkdir(parents=True, exist_ok=True)
        path = _mirror_path(job_id)
        tmp = path.with_suffix(f".{threading.get_ident():x}.tmp")
        tmp.write_text(json.dumps(record))
        with _MIRROR_LOCK:
            if seq and seq < _WRITTEN.get(job_id, 0):
                tmp.unlink(missing_ok=True)
                return
            os.replace(tmp, path)
            if seq:
                _WRITTEN[job_id] = seq
    except Exception as exc:  # noqa: BLE001 - bookkeeping, never the work itself
        log.debug("jobstore: couldn't mirror job %s: %s", job_id, exc)


def register(job_id: str, data: dict, uid: Optional[str] = None) -> None:
    """Start tracking a job. `uid` is the account that started it; job status
    carries drafted titles and prices, so a logged-in user's job is readable
    only by them (see `snapshot`). Anonymous jobs have no owner and stay
    readable by whoever holds the id, matching how the rest of the app treats
    logged-out sessions."""
    with _LOCK:
        job = {**data, "id": job_id, "_uid": uid, "_rev": 0}
        _JOBS[job_id] = job
        _SNAPSHOTS.pop(job_id, None)
        _BRIEFS.pop(job_id, None)
        # Evict FINISHED jobs first. Dicts keep insertion order, and dropping
        # the oldest blindly could evict a bulk batch that is still running —
        # its own poller would then be told the batch doesn't exist, which is
        # the failure this module exists to prevent.
        while len(_JOBS) > JOBS_MAX:
            finished = next((k for k, v in _JOBS.items() if v.get("done")), None)
            dropped = finished if finished is not None else next(iter(_JOBS))
            _JOBS.pop(dropped)
            _SNAPSHOTS.pop(dropped, None)
            _BRIEFS.pop(dropped, None)
            _WRITTEN.pop(dropped, None)
        record, seq = _record(job), next(_SEQ)
    _write_mirror(job_id, record, seq)


def update(job_id: str, **fields) -> None:
    """Merge `fields` into a job's status. A no-op for an unknown job.

    Finishing a job SETTLES its up-front charges. `_refunds` means "taken from
    the seller and not yet earned", and a worker that reaches done has already
    settled up in-process — it either delivered the draft (so the charge was
    earned) or hit its own except/finally and refunded there. Only a job that
    never reaches done leaves the record behind for a later boot to act on,
    which is precisely the case where nothing in this process ever ran.
    """
    with _LOCK:
        job = _JOBS.get(job_id)
        if job is None:
            return
        job.update(fields)
        if fields.get("done"):
            job.pop("_refunds", None)
        job["_rev"] = job.get("_rev", 0) + 1
        # Snapshot under the lock, write outside it: the mirror is disk I/O and
        # every progress tick in the batch would otherwise queue behind it.
        record, seq = _record(job), next(_SEQ)
    _write_mirror(job_id, record, seq)


def request_cancel(job_id: str, uid: Optional[str] = None) -> Optional[str]:
    """Stop a running job at the seller's request.

    Returns "stopping" when the job was running and is now marked stopped,
    "finished" when it had already ended, and None when the caller may not see
    this job at all — unknown id or someone else's, which the endpoint answers
    as 404 for the same reason `snapshot` does.

    The job is marked DONE here, by the request, rather than when the worker
    notices the flag. That is the whole point: the batch a seller wants to stop
    is usually the one that stopped answering, and a worker wedged in a
    provider call that never returns would leave them on the same frozen
    progress bar this exists to escape. `_cancel` is what the worker reads at
    its next checkpoint; `done` is what frees the client immediately.

    A worker that finishes the item already in flight and only then stops
    writes its drafts onto this finished record. That is honest — those drafts
    are real, and they are saved either way — and it cannot un-finish the job:
    nothing here goes back to done=False.
    """
    with _LOCK:
        job = _JOBS.get(job_id)
        if job is None:
            return None
        owner = job.get("_uid")
        if owner and owner != uid:
            return None
        if job.get("done"):
            return "finished"
        job["_cancel"] = True
        job.update(done=True, cancelled=True, phase="stopped")
        job["_rev"] = job.get("_rev", 0) + 1
        record, seq = _record(job), next(_SEQ)
    _write_mirror(job_id, record, seq)
    return "stopping"


def cancel_requested(job_id: str) -> bool:
    """Whether this job has been asked to stop. Workers check it between units
    of work they can afford to walk away from — never mid-item, where stopping
    would throw away AI that has already been paid for."""
    with _LOCK:
        job = _JOBS.get(job_id)
        return bool(job and job.get("_cancel"))


def snapshot(job_id: str, uid: Optional[str] = None) -> Optional[dict]:
    """A caller-safe copy of a job's status, or None when `uid` may not see it.

    None covers both "no such job" and "someone else's job" on purpose: the
    endpoint answers 404 either way rather than confirming that an id exists.
    """
    with _LOCK:
        job = _JOBS.get(job_id)
        if job is None:
            return None
        owner = job.get("_uid")
        if owner and owner != uid:
            return None
        # Every underscore key is internal bookkeeping (_uid, _rev), not API,
        # so it is left out before the copy rather than copied and dropped.
        public = {k: v for k, v in job.items() if not k.startswith("_")}
        return json.loads(json.dumps(public))  # deep copy, safe to hand out


def internal(job_id: str, uid: Optional[str] = None) -> Optional[dict]:
    """The WHOLE job, bookkeeping keys and all, for this app's own code.

    `snapshot` exists to strip those keys before anything leaves the process;
    this is the other half of that split, for a route that has to ACT on them
    rather than publish them. The guidance step is the one that needs it: its
    answer has to reach the session a paused upload belongs to, and the
    grouping a paused batch stopped on, and neither of those may ever be
    served to a client.

    Same ownership rule as `snapshot`, and the same None for both "no such
    job" and "not yours", so a caller cannot turn this into a way of asking
    whether someone else's id exists.
    """
    with _LOCK:
        job = _JOBS.get(job_id)
        if job is None:
            return None
        owner = job.get("_uid")
        if owner and owner != uid:
            return None
        return json.loads(json.dumps(job))  # deep copy, safe to hand out


def claim(job_id: str, expect_phase: str, uid: Optional[str] = None,
          **fields) -> Optional[dict]:
    """Move a job OUT of `expect_phase`, and hand back what it was.

    Check-then-act on a phase is a race the guidance step cannot afford. Two
    answers arriving together — a double tap, a retry landing beside the
    original — would both read "awaiting_notes", both start a drafting run
    over the same pile, and the seller would be charged for every item twice.
    Doing the read and the write under one lock means exactly one caller is
    handed the job, and every other can be told, honestly, that it has moved
    on.

    What comes back is the job as it was BEFORE `fields` were merged — a deep
    copy, bookkeeping keys included, like `internal`, because acting on it is
    the whole point. None means "not in that phase", "already finished", "no
    such job" or "not yours": the caller has not claimed it, and cannot tell
    which, exactly as the other readers here cannot.
    """
    with _LOCK:
        job = _JOBS.get(job_id)
        if job is None:
            return None
        owner = job.get("_uid")
        if owner and owner != uid:
            return None
        if job.get("done") or job.get("phase") != expect_phase:
            return None
        was = json.loads(json.dumps(job))  # deep copy, safe to hand out
        job.update(fields)
        job["_rev"] = job.get("_rev", 0) + 1
        record, seq = _record(job), next(_SEQ)
    _write_mirror(job_id, record, seq)
    return was


def revise(job_id: str, expect_phase: str, uid: Optional[str] = None,
           expect_rev: Optional[int] = None, **fields) -> Optional[dict]:
    """Edit a job that is PAUSED in `expect_phase`, and leave it paused.

    `claim` is the other half of this: it takes a job out of its pause and
    hands it to exactly one caller. This one changes what the pause is ABOUT
    -- the photos the guidance step is asking over (see main.delete_pending_
    photo) -- and the job must still be waiting when it returns, for the
    same answer it was waiting for before.

    Two things are checked under the one lock, and both are the difference
    between an edit and a lost one:

      * the phase, because a job that has moved on has a worker reading the
        very fields this would rewrite;
      * `expect_rev`, when the caller has one. The new value of a field here
        is DERIVED from the old (a photo list with one gone), which a plain
        merge cannot express: two deletes that both read revision 5 would each
        write their own idea of the whole list, and the photo the first one
        removed would come back. Handing back None instead lets the caller say
        so rather than quietly undo it.

    Returns the job as it now IS -- a deep copy, bookkeeping keys included,
    like `internal` -- or None when it was not in that phase, not at that
    revision, finished, unknown, or not this caller's.
    """
    with _LOCK:
        job = _JOBS.get(job_id)
        if job is None:
            return None
        owner = job.get("_uid")
        if owner and owner != uid:
            return None
        if job.get("done") or job.get("phase") != expect_phase:
            return None
        if expect_rev is not None and job.get("_rev", 0) != expect_rev:
            return None
        job.update(fields)
        job["_rev"] = job.get("_rev", 0) + 1
        now = json.loads(json.dumps(job))  # deep copy, safe to hand out
        record, seq = _record(job), next(_SEQ)
    _write_mirror(job_id, record, seq)
    return now


def annotate(job_id: str, field: str, key: str, value,
             expect_phase: Optional[str] = None,
             when: Optional[Callable[[Optional[dict]], bool]] = None) -> bool:
    """Set one entry of a dict-valued field, WITHOUT moving the job's revision.

    For results that arrive on their own clock while a job is paused — a
    Google lookup finishing for one item of the guidance step — and that
    nothing derives anything from. `revise` callers write against `_rev`
    (main.delete_pending_photo and the merge both do), so a lookup that
    bumped it would turn the seller's delete, landing a moment later, into a
    "this batch moved on" refusal over nothing they did. The served status is
    still refreshed: its caches are dropped here rather than keyed off a
    revision that did not move.

    `when`, if given, is asked about the entry as it stands, under the lock,
    and nothing is written unless it says yes — how a lookup started for a
    photo the seller has since removed is kept from landing over the one
    started for the photo that replaced it. False when nothing was written:
    no such job, finished, not in `expect_phase`, or `when` said no.
    """
    with _LOCK:
        job = _JOBS.get(job_id)
        if job is None or job.get("done"):
            return False
        if expect_phase and job.get("phase") != expect_phase:
            return False
        current = dict(job.get(field) or {})
        if when is not None and not when(current.get(key)):
            return False
        current[key] = value
        job[field] = current
        _SNAPSHOTS.pop(job_id, None)
        _BRIEFS.pop(job_id, None)
        record, seq = _record(job), next(_SEQ)
    _write_mirror(job_id, record, seq)
    return True


def snapshot_json(job_id: str, uid: Optional[str] = None) -> Optional[str]:
    """`snapshot` as a ready-to-serve JSON body, cached until the job changes.
    Same None semantics (unknown job or not yours)."""
    with _LOCK:
        job = _JOBS.get(job_id)
        if job is None:
            return None
        owner = job.get("_uid")
        if owner and owner != uid:
            return None
        rev = job.get("_rev", 0)
        hit = _SNAPSHOTS.get(job_id)
        if hit is None or hit[0] != rev:
            public = {k: v for k, v in job.items() if not k.startswith("_")}
            hit = (rev, json.dumps(public))
            _SNAPSHOTS[job_id] = hit
        return hit[1]


def brief_json(job_id: str, uid: Optional[str] = None) -> Optional[str]:
    """`snapshot_json` minus the drafted items — the "is it finished yet?"
    answer on its own.

    The app shell watches the running batch from every screen (the banner
    that says one is processing has to stop saying it when the batch ends,
    whichever tab the seller is on), and a 30-item batch's full status is a
    ~1MB body. This is the few hundred bytes that question actually needs,
    cached per change exactly like the full one.
    """
    with _LOCK:
        job = _JOBS.get(job_id)
        if job is None:
            return None
        owner = job.get("_uid")
        if owner and owner != uid:
            return None
        rev = job.get("_rev", 0)
        hit = _BRIEFS.get(job_id)
        if hit is None or hit[0] != rev:
            public = {k: v for k, v in job.items()
                      if not k.startswith("_") and k != "items"}
            public["total_items"] = job.get("total_items") or len(job.get("items") or [])
            hit = (rev, json.dumps(public))
            _BRIEFS[job_id] = hit
        return hit[1]


def _record(job: dict) -> dict:
    return {k: job[k] for k in MIRROR_FIELDS if k in job}


def _progress(record: dict, unit: str) -> str:
    """" (3 of 10 <unit>)" from a mirrored record's counters, or "" when it
    never recorded a total."""
    total = record.get("total_items") or 0
    current = record.get("current") or 0
    return f" ({min(current, total)} of {total} {unit})" if total else ""


def interrupted_message(record: dict) -> str:
    """Why a mirrored job that was still running has no result: the process it
    ran in went away. Names the phase and count it reached, so the answer is
    "it stopped optimizing photo 37 of 38" rather than a shrug."""
    if record.get("kind") == "ebay-import":
        # The store mirror, not a photo batch: nothing was drafted, and what it
        # did import is already in Listings.
        where = _progress(record, "listings in")
        return ("The server restarted while mirroring your eBay store"
                f"{where}, so the sync stopped early. Whatever it imported is "
                "in Listings — run Sync with eBay again to finish.")
    if record.get("kind") == "identify":
        # A single item, not a pile — there is no partial batch to salvage and
        # nothing was written, so don't send the seller looking in Drafts.
        return ("The server restarted before the AI finished this item, so no "
                "draft was saved. Please try again.")
    if record.get("kind") == "crosspost-etsy":
        where = _progress(record, "sent")
        return ("The server restarted while crossposting to Etsy"
                f"{where}, so the run stopped early. What it sent is on Etsy — "
                "check your shop's drafts for the one it was sending, then run "
                "the rest again.")
    if record.get("kind") == "enrich":
        # Filling in a group of existing listings. Each one is saved (and
        # pushed to eBay) as it finishes, so an interrupted run leaves real
        # work behind — and pointing the seller at Drafts, as the photo-batch
        # wording below does, would send them somewhere their listings aren't.
        where = _progress(record, "done")
        return ("The server restarted while filling in your listings"
                f"{where}, so the run stopped early. The ones it finished are "
                "filled in — run it again for the rest.")
    if record.get("kind") == "reprice":
        # The Manage tab's "Lower prices…". Each cut reaches eBay as it is
        # made, so the ones that finished are not to be cut again: the seller
        # ticks the rest and runs it for those.
        where = _progress(record, "done")
        return ("The server restarted while lowering your prices"
                f"{where}, so the run stopped early. The ones it finished are "
                "lowered on eBay — tick the rest and run it again for those.")
    if record.get("kind") == "end-and-relist":
        # Each listing is ended and its copy published before the next is
        # started, so a stop leaves at most one between the two: ended, with
        # its fresh copy saved as a draft one Publish away.
        where = _progress(record, "done")
        return ("The server restarted while ending and relisting"
                f"{where}, so the run stopped early. The ones it relisted are "
                "live — check Active for those and Inactive for the rest, and "
                "look in Drafts for one that was ended but not yet put back.")
    if record.get("kind") == "end-listings":
        where = _progress(record, "done")
        return ("The server restarted while ending your listings"
                f"{where}, so the run stopped early. The ones it ended are off "
                "eBay — tick the rest on Active and run it again for those.")
    if record.get("kind") == "store-category":
        where = _progress(record, "done")
        return ("The server restarted while moving your listings"
                f"{where}, so the run stopped early. The ones it moved are on "
                "their new shelf on eBay — tick the rest and run it again.")
    if record.get("kind") == "offers":
        # "Send offers…". Each offer is stamped on its listing as it goes out,
        # which takes it out of the group — so running it again reaches only
        # the listings this run never got to, never the same watchers twice.
        where = _progress(record, "done")
        return ("The server restarted while sending your offers"
                f"{where}, so the run stopped early. The offers it sent are "
                "with your buyers — run it again for the rest.")
    phase = record.get("phase")
    current = record.get("current") or 0
    photos = record.get("total_photos") or 0
    items = record.get("total_items") or 0
    if phase == AWAITING_NOTES:
        # It was waiting on the SELLER, not on the machine, and nothing had
        # been drafted or charged for a draft. The next boot normally puts the
        # question straight back (main._resume_interrupted_batches); this is
        # what is left when it could not, which in practice means the photos
        # were swept while it waited.
        return ("The server restarted while this batch was waiting for your "
                "notes, and its photos are no longer here. Nothing was "
                "drafted and nothing was charged — please upload them again.")
    if phase == "identifying":
        # What FINISHED, not which item it was on: several are drafted at
        # once, so "it stopped on item 2" would name one of three in flight
        # and imply the other two were never started.
        where = (f" with {min(current, items)} of {items} items drafted"
                 if items else "")
        return (f"The server restarted{where}, so this batch stopped early. "
                "The items it had already finished are saved in Drafts — "
                "please run the rest again.")
    # Everything before "identifying" has drafted NOTHING, so pointing the
    # seller at Drafts sends them to an empty list and reads as lost work.
    # A batch stopped here is normally picked straight back up on the next
    # boot (main._resume_interrupted_batches); this message is what is left
    # when it could not be — the photos were swept, or it has already failed
    # this way too many times.
    if phase == "optimizing" and photos:
        where = f" while preparing photo {min(current, photos)} of {photos}"
    elif phase == "grouping":
        where = " while sorting the photos into items"
    elif phase == "uploading":
        where = " while receiving the photos"
    else:
        # No phase recorded, so we genuinely don't know how far it got. Say
        # that, rather than guessing — promising drafts that aren't there and
        # denying drafts that are are both worse than pointing them at the list.
        return ("The server restarted, so this batch stopped early. Check "
                "Drafts for anything it finished, then run the rest again.")
    return (f"The server restarted{where}, so this batch stopped before it "
            "drafted anything. Nothing was saved — please upload the photos "
            "again.")


def adopt_mirrors() -> list[dict]:
    """Load mirrored jobs back into memory at startup and return the records
    that were interrupted. A job still marked running died with the process
    that owned it, so it is adopted as a finished job carrying that
    explanation.

    Returning the records (rather than just a count) is what lets the caller
    try to RESUME some of them — the verdict here is "this job's process went
    away", which is a description of what happened, not a decision that the
    work is lost. Only the caller knows which jobs can be picked up safely.
    A job the seller stopped that still holds an unearned charge comes back
    too, already done, so the caller can pay it back (it never resumes one).

    Two rules keep this from ever destroying a live job: a job already in
    memory is left alone (memory is always fresher than its own mirror), and
    the interrupted verdict is applied in memory only, never written back. The
    mirror stays a record of last-known state, which is what makes the verdict
    safe to re-derive on the next restart — and what stops this pass from
    rewriting a job that some other process is still working on."""
    try:
        # (mtime, path), oldest first. Each file is stat'ed once, here: the
        # age split below reuses it rather than asking the disk again.
        files = sorted(((p.stat().st_mtime, p)
                        for p in _mirror_dir().glob("*.json")),
                       key=lambda pair: pair[0])
        # Half-written mirrors from the crash we're recovering from: os.replace
        # never got to rename them, and nothing else ever will.
        strays = list(_mirror_dir().glob("*.tmp"))
    except Exception as exc:  # noqa: BLE001 - no mirror dir yet, or unreadable
        log.debug("jobstore: no job mirrors to load (%s)", exc)
        return []
    cutoff = time.time() - MIRROR_TTL
    fresh = [p for mtime, p in files if mtime > cutoff]
    stale = [p for mtime, p in files if mtime <= cutoff]
    for path in strays + stale + fresh[:-MIRROR_MAX]:
        path.unlink(missing_ok=True)
    interrupted: list[dict] = []
    for path in fresh[-JOBS_MAX:]:
        try:
            record = json.loads(path.read_text())
        except Exception:  # noqa: BLE001 - a torn or hand-edited file
            continue
        if not isinstance(record, dict) or not record.get("id"):
            continue
        with _LOCK:
            if record["id"] in _JOBS:
                continue  # live in this process — the mirror is the stale copy
            if not record.get("done"):
                error = record.get("error") or interrupted_message(record)
                # Handed over AS MIRRORED -- still running -- with the reason
                # beside it. The resume passes read `done` as "finished, leave
                # it", and a copy taken after the verdict below said done for
                # every one of them: no crosspost was ever picked back up.
                interrupted.append({**record, "error": error})
                record["done"] = True
                record["error"] = error
            elif record.get("_cancel") and record.get("_refunds"):
                # Stopped by the seller, which marks a job done at once, and
                # then the process went before its worker settled the
                # up-front charge -- or there never was a worker: a pipeline
                # paused for notes. A worker that settles pops `_refunds`
                # (see `update`), so one still here was never earned. Handed
                # over to be paid back; `_cancel` keeps every resume pass off
                # it, and the refund is keyed so a second boot cannot repeat it.
                interrupted.append(dict(record))
            _JOBS[record["id"]] = record
    if _JOBS:
        log.info("jobstore: adopted %d job record(s) from disk (%d interrupted "
                 "by the restart)", len(_JOBS), len(interrupted))
    return interrupted


def reset() -> None:
    """Drop everything held in memory. For tests — the store is process-wide."""
    with _LOCK:
        _JOBS.clear()
        _SNAPSHOTS.clear()
        _BRIEFS.clear()
    with _MIRROR_LOCK:
        _WRITTEN.clear()


# --- infra: a deploy is not the batch's fault ---------------------------------
# A restart used to spend a batch's resume budget whatever ended the process,
# so a long batch caught by three deploys was abandoned and refunded although
# nothing was wrong with it. A process that stops on purpose (a stop signal,
# or the server's own shutdown) now leaves a marker naming the jobs it was
# still running; the next boot reads it once, deletes it, and does not count
# those restarts against them. A crash or an out-of-memory kill leaves no
# marker, so the guard against a batch that keeps killing the machine still
# holds. The marker is not a job mirror: it is named so that neither of
# adopt_mirrors' globs (*.json, *.tmp) ever touches it.
CLEAN_STOP = "clean-stop.marker"
# How many restarts one batch may be excused over its whole life: the count
# is kept in its mirror and never handed back, a crash in between included.
# A deploy cannot be the batch's fault, but a marker that kept being written
# for the same batch (a batch that hangs the machine until the platform
# restarts it, say) must not keep it alive for ever: past this, its restarts
# count again.
MAX_CLEAN_STOPS = 5
# Which process wrote a marker, for whoever reads the file. A PID cannot
# tell: a fresh container starts the server under the same PID every time.
# Nothing decides on it (see note_clean_stop).
_BOOT = os.urandom(8).hex()
# The stop-watch thread writes the marker when the signal arrives and the
# server's shutdown writes it again after the drain; one at a time.
_STOP_LOCK = threading.Lock()


def _read_clean_stop(path: Path) -> Optional[dict]:
    try:
        data = json.loads(path.read_text())
    except FileNotFoundError:
        return None
    except Exception:  # noqa: BLE001 - torn or hand-edited: excuse nothing
        return {}
    return data if isinstance(data, dict) else {}


def _marker_jobs(data: dict) -> set[str]:
    jobs = data.get("jobs")
    if not isinstance(jobs, list):
        return set()
    return {job_id for job_id in jobs if isinstance(job_id, str) and job_id}


def note_clean_stop() -> None:
    """Record that this process is stopping on purpose, and which jobs it is
    leaving unfinished. Idempotent; best-effort; never raises."""
    with _LOCK:
        running = {job_id for job_id, record in _JOBS.items()
                   if not record.get("done")}
    path = _mirror_dir() / CLEAN_STOP
    part = path.with_name(path.name + ".part")
    try:
        with _STOP_LOCK:
            earlier = _read_clean_stop(path)
            if earlier:
                # A marker nobody has read yet keeps its jobs. It may be the
                # last process's (this one was told to stop while it was
                # still booting: those jobs are still owed their excuse), or
                # this process's own from the signal, which the shutdown
                # writes again -- and that second write must not drop what
                # the first carried over. A job named here that has since
                # finished is never resumed, so the name excuses nothing.
                running |= _marker_jobs(earlier)
            path.parent.mkdir(parents=True, exist_ok=True)
            part.write_text(json.dumps({"at": time.time(), "boot": _BOOT,
                                        "jobs": sorted(running)}))
            os.replace(part, path)
    except Exception as exc:  # noqa: BLE001 - a full volume must not block a stop
        log.warning("jobstore: could not record the clean stop: %s", exc)
        return
    if running:
        log.info("jobstore: stopping with %d job(s) unfinished; the next boot "
                 "picks them up without counting this restart", len(running))


def take_clean_stop() -> set[str]:
    """The jobs the last process left unfinished when it stopped on purpose.

    Read once: the marker is deleted as it is read, so it can excuse one
    restart and no more. Empty when the last process did not stop cleanly."""
    path = _mirror_dir() / CLEAN_STOP
    data = _read_clean_stop(path)
    if data is None:
        return set()
    try:
        path.unlink(missing_ok=True)
    except OSError as exc:  # read-only volume: MAX_CLEAN_STOPS still bounds it
        log.warning("jobstore: could not remove the clean-stop marker: %s", exc)
    return _marker_jobs(data)


def clean_stop_recorded() -> bool:
    """Whether the last process left the marker, without taking it: for the
    boot record (services/vitals), which has to look before the resume pass
    reads and removes it."""
    try:
        return (_mirror_dir() / CLEAN_STOP).exists()
    except OSError:
        return False


# --- a deleted account's jobs (package media-pipeline) -----------------------

# The owner a deleted account's job is left with. Never a real account id, and
# set, so `snapshot` and every other reader refuse it to everyone.
_FORGOTTEN_UID = "(deleted account)"


class _Forgotten(dict):
    """A deleted account's job record, left in memory only so that a worker
    still holding the job sees the stop at its next checkpoint.

    It takes nothing new. The item a worker had in flight still reports in
    when it finishes (`update` with its title, the listing it saved), and a
    plain record would carry that onto the volume again, under the mirror
    the deletion has just removed."""

    def __setitem__(self, key, value) -> None:
        if key == "_rev":  # the stores' own bookkeeping, not content
            super().__setitem__(key, value)

    def update(self, *_args, **_kwargs) -> None:
        return None


def forget_user(uid: str) -> int:
    """Remove what the job store holds about a deleted account. Returns how
    many job records went. Never raises.

    A record names its account (`_uid`) and carries the drafted titles, the
    item notes and the search answers, in memory and in its mirror on the
    volume, and mirrors are pruned only at boot, after a week. So each of
    the account's jobs in memory is stopped as Stop stops one (a worker
    walks away at its next checkpoint), keeps nothing but that (see
    _Forgotten), can no longer be read by anyone, and loses its mirror, with
    a write of it already on its way dropped. Mirrors an earlier boot wrote,
    which this process never loaded, are read and removed when they are the
    account's.
    """
    if not uid:
        return 0
    gone: list[str] = []
    with _LOCK:
        for job_id, job in list(_JOBS.items()):
            if job.get("_uid") != uid:
                continue
            _JOBS[job_id] = _Forgotten(
                id=job_id, kind=job.get("kind"), phase="stopped", done=True,
                cancelled=True, _cancel=True, _uid=_FORGOTTEN_UID,
                _rev=job.get("_rev", 0) + 1)
            _SNAPSHOTS.pop(job_id, None)
            _BRIEFS.pop(job_id, None)
            gone.append(job_id)
        # Newer than every snapshot taken so far, so a mirror write of one of
        # these jobs that is still on its way lands as stale and is dropped.
        fence = next(_SEQ)
    with _MIRROR_LOCK:
        for job_id in gone:
            _WRITTEN[job_id] = fence
            try:
                _mirror_path(job_id).unlink(missing_ok=True)
            except Exception as exc:  # noqa: BLE001 - the rest still go
                log.warning("jobstore: couldn't remove the mirror of %s: %s",
                            job_id, exc)
    older = 0
    try:
        paths = sorted(_mirror_dir().glob("*.json"))
    except Exception:  # noqa: BLE001 - no mirror directory yet
        paths = []
    for path in paths:
        try:
            record = json.loads(path.read_text())
        except Exception:  # noqa: BLE001 - torn, or removed meanwhile
            continue
        if not isinstance(record, dict) or record.get("_uid") != uid:
            continue
        try:
            with _MIRROR_LOCK:
                path.unlink(missing_ok=True)
        except Exception as exc:  # noqa: BLE001
            log.warning("jobstore: couldn't remove %s: %s", path.name, exc)
            continue
        if record.get("id") not in gone:
            older += 1
    return len(gone) + older
