"""Only so many large photos are decoded at once, across the whole process.

A JPEG is decoded at a reduced scale and costs a few tens of MB. A PNG,
HEIC or WebP has no such shortcut: a 12MP HEIC took about 120MB to decode
and a 24MP PNG about 130MB, on a 2GB machine with no swap. Every upload
request and every batch decoded independently, so ten sellers uploading at
once could take the machine down for everyone.

Now a decode that cannot be reduced waits for one of
config.IMAGE_DECODE_CONCURRENCY slots (2 by default). A JPEG does not wait.
A wait longer than config.IMAGE_DECODE_WAIT_SECONDS is refused with a
sentence rather than queued for ever, and a slot is always given back,
whether the decode worked or not. A thread that already holds a slot does
not wait for a second one, so nothing deadlocks on itself.
"""
from __future__ import annotations

import threading
import time

import pytest

pytest.importorskip("PIL")

from PIL import Image  # noqa: E402

from backend import config  # noqa: E402
from backend.services import images  # noqa: E402


@pytest.fixture()
def gauge(monkeypatch):
    """Counts how many photos are inside the decode at the same moment, by
    holding each one there for a little while."""
    state = {"now": 0, "most": 0}
    lock = threading.Lock()
    real = images.ImageOps.exif_transpose

    def _slow(img, *a, **k):
        with lock:
            state["now"] += 1
            state["most"] = max(state["most"], state["now"])
        try:
            time.sleep(0.15)
            return real(img, *a, **k)
        finally:
            with lock:
                state["now"] -= 1

    monkeypatch.setattr(images.ImageOps, "exif_transpose", _slow)
    return state


def _pngs(tmp_path, n):
    paths = []
    for i in range(n):
        p = tmp_path / f"p{i}.png"
        Image.new("RGB", (400, 300), (i * 20 % 255, 80, 120)).save(p)
        paths.append(p)
    return paths


@pytest.fixture()
def all_slots_taken(monkeypatch):
    """Every decode slot held by other work -- other threads, as other
    sellers' uploads would be -- until the test is done with it."""
    from backend.services import workload

    monkeypatch.setattr(config, "IMAGE_DECODE_CONCURRENCY", 1, raising=False)
    monkeypatch.setattr(config, "IMAGE_DECODE_WAIT_SECONDS", 1, raising=False)
    holding, done = threading.Event(), threading.Event()

    def _hold():
        with workload.decode_slot(heavy=True):
            holding.set()
            done.wait(30)

    holder = threading.Thread(target=_hold)
    holder.start()
    assert holding.wait(10)
    yield done
    done.set()
    holder.join(10)


def _detailed_png(path, size=(400, 300)):
    img = Image.new("RGB", size)
    for x in range(0, size[0], 8):
        for y in range(0, size[1], 8):
            img.paste(((x * 7) % 251, (y * 5) % 241, (x + y) % 239),
                      (x, y, x + 8, y + 8))
    img.save(path)
    return path


def _run_all(fn, paths):
    errors = []

    def _one(p):
        try:
            fn(p)
        except Exception as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=_one, args=(p,)) for p in paths]
    for t in threads:
        t.start()
    for t in threads:
        t.join(30)
    return errors


def test_no_more_than_the_ceiling_decode_at_once(tmp_path, monkeypatch, gauge):
    monkeypatch.setattr(config, "IMAGE_DECODE_CONCURRENCY", 2, raising=False)
    monkeypatch.setattr(config, "IMAGE_DECODE_WAIT_SECONDS", 30, raising=False)
    errors = _run_all(images._load, _pngs(tmp_path, 8))
    assert errors == []
    assert gauge["most"] <= 2, f"{gauge['most']} decodes ran at once"


def test_the_ai_thumbnails_share_the_same_ceiling(tmp_path, monkeypatch, gauge):
    monkeypatch.setattr(config, "IMAGE_DECODE_CONCURRENCY", 1, raising=False)
    monkeypatch.setattr(config, "IMAGE_DECODE_WAIT_SECONDS", 30, raising=False)
    errors = _run_all(images.thumb_jpeg, _pngs(tmp_path, 4))
    assert errors == []
    assert gauge["most"] == 1


def test_a_jpeg_does_not_wait_for_a_slot(tmp_path, all_slots_taken):
    from backend.services import workload

    jpg = tmp_path / "a.jpg"
    Image.new("RGB", (4000, 3000), (10, 120, 200)).save(jpg, quality=80)
    png = _pngs(tmp_path, 1)[0]
    img, shot = images._load(jpg)
    assert shot == (4000, 3000) and max(img.size) == images.TARGET_SIZE
    started = time.monotonic()
    with pytest.raises(workload.Busy) as caught:
        images._load(png)
    assert time.monotonic() - started < 10
    assert "busy" in str(caught.value).lower()
    # The other work finishes and gives its slot back: the photo goes through.
    all_slots_taken.set()
    deadline = time.monotonic() + 10
    while workload.decode_slots_free() < 1 and time.monotonic() < deadline:
        time.sleep(0.01)
    img, _shot = images._load(png)
    assert img.size == (400, 300)


def test_a_slot_is_given_back_when_the_decode_fails(tmp_path, monkeypatch):
    from backend.services import workload

    monkeypatch.setattr(config, "IMAGE_DECODE_CONCURRENCY", 1, raising=False)
    monkeypatch.setattr(config, "IMAGE_DECODE_WAIT_SECONDS", 1, raising=False)
    good = _detailed_png(tmp_path / "good.png")
    bad = tmp_path / "bad.png"
    bad.write_bytes(good.read_bytes()[:int(good.stat().st_size * 0.3)])
    with images.open_image(bad) as img:  # it opens: the decode is what fails
        assert img.size == (400, 300)
    for _ in range(3):
        with pytest.raises(images.Incomplete):
            images._load(bad)
    assert workload.decode_slots_free() == 1
    img, _shot = images._load(good)
    assert img.size == (400, 300)


def test_a_thread_holding_a_slot_does_not_wait_for_another(tmp_path, monkeypatch):
    from backend.services import workload

    monkeypatch.setattr(config, "IMAGE_DECODE_CONCURRENCY", 1, raising=False)
    monkeypatch.setattr(config, "IMAGE_DECODE_WAIT_SECONDS", 1, raising=False)
    png = _pngs(tmp_path, 1)[0]
    with workload.decode_slot(heavy=True):
        img, _shot = images._load(png)
    assert img.size == (400, 300)
    assert workload.decode_slots_free() == 1


def test_the_batch_reports_a_busy_photo_and_goes_on(tmp_path, all_slots_taken):
    src = tmp_path / "src"
    src.mkdir()
    Image.new("RGB", (400, 300), (200, 80, 40)).save(src / "a.png")
    Image.new("RGB", (400, 300), (40, 80, 200)).save(src / "b.jpg")
    results = images.optimize_all(src, tmp_path / "out")
    assert "busy" in results[0]["error"].lower()
    assert results[1]["output_size"] == (400, 300)
