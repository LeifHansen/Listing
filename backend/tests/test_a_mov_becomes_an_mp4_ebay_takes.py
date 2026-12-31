"""A .mov can be added to a listing, and what eBay gets is an MP4.

An iPhone records .mov, so "eBay only takes MP4, export it as .mp4 (H.264)"
turned away the file nearly every seller has, with homework. eBay's limit is
real -- MP4 holding H.264, and an iPhone's is HEVC in HDR -- so the server does
the converting.

These run the real ffmpeg on real (tiny) videos. A faked converter would pass
on every way this actually goes wrong: washed-out colour, a sideways picture,
the seller's home address left in the file.
"""
from __future__ import annotations

import io
import re
import subprocess
import time

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")
imageio_ffmpeg = pytest.importorskip("imageio_ffmpeg")

from backend import main, storage  # noqa: E402
from backend.services import ebay_video, video_convert  # noqa: E402
from backend.tests.test_a_listing_carries_as_many_videos_as_ebay_takes import (  # noqa: E402
    mp4_bytes)
from backend.tests.test_a_video_added_to_a_live_listing_reaches_ebay import (  # noqa: E402, F401
    SID, _ids, _update, shop)

HOME = "+37.3318-122.0312+010/"
HEVC = ["-c:v", "libx265", "-preset", "ultrafast", "-tag:v", "hvc1", "-x265-params",
        "log-level=error"]
HLG = ["-c:v", "libx265", "-preset", "ultrafast", "-tag:v", "hvc1", "-x265-params",
       "log-level=error:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc"]
H264 = ["-c:v", "libx264", "-preset", "ultrafast"]


def _ffmpeg(*args) -> bytes:
    done = subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), "-hide_banner", "-nostdin",
                           "-loglevel", "error", "-y", *map(str, args)],
                          capture_output=True, check=False)
    assert done.returncode == 0, done.stderr.decode()[-800:]
    return done.stdout


def make_mov(path, codec=HEVC, size="320x240", rate=30, seconds=0.5, look="",
             audio=("-c:a", "aac")):
    """A small .mov shaped like a phone's: tagged with where it was shot."""
    picture = f"testsrc2=s={size}:r={rate}:d={seconds}"
    sound = (["-f", "lavfi", "-i", f"sine=440:d={seconds}", *audio] if audio else [])
    _ffmpeg("-f", "lavfi", "-i", picture + (f",{look}" if look else ""), *sound,
            *codec, "-metadata", f"location={HOME}", "-f", "mov", path)
    return path


def look_at(path) -> str:
    return subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), "-hide_banner", "-i", str(path)],
                          capture_output=True, check=False).stderr.decode()


def grey_at_centre(path) -> int:
    """The brightness of the first frame's middle pixel, 0-255."""
    return _ffmpeg("-i", path, "-frames:v", "1", "-vf", "crop=2:2,format=gray",
                   "-f", "rawvideo", "-")[0]


# --- the conversion ----------------------------------------------------------

def test_an_iphone_video_becomes_h264_in_an_mp4(tmp_path):
    src = make_mov(tmp_path / "a.mov")
    assert ebay_video.check(src), "the sample is not something eBay refuses"

    video_convert.convert(src, tmp_path / "a.mp4")

    assert ebay_video.check(tmp_path / "a.mp4") is None
    seen = look_at(tmp_path / "a.mp4")
    assert "Video: h264" in seen and "yuv420p(" in seen and "Audio: aac" in seen
    assert ebay_video.probe(tmp_path / "a.mp4")["seconds"] == pytest.approx(0.5, abs=0.1)
    # The index comes first, so the editor can play it before it has it all.
    head = (tmp_path / "a.mp4").read_bytes()
    assert head.index(b"moov") < head.index(b"mdat")


@pytest.mark.parametrize("signal,low,high", [
    (0.38, 102, 125),       # HDR's middle grey stays a middle grey
    (0.75, 200, 235),       # its plain white is white, and not blown out
])
def test_hdr_colour_is_not_washed_out(tmp_path, signal, low, high):
    """Brightness an HDR file means, against what the MP4 shows. Read as
    ordinary video these come out at 97 and 191: a white item turned grey."""
    luma = round(64 + 876 * signal)
    src = make_mov(tmp_path / "a.mov", codec=HLG, look=(
        f"format=yuv420p10le,geq=lum={luma}:cb=512:cr=512,setparams="
        "color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv"))
    assert "arib-std-b67" in look_at(src)

    video_convert.convert(src, tmp_path / "a.mp4")

    assert low <= grey_at_centre(tmp_path / "a.mp4") <= high
    seen = look_at(tmp_path / "a.mp4")
    assert "arib-std-b67" not in seen and "bt2020" not in seen


def test_a_video_already_in_h264_keeps_every_frame_as_it_was(tmp_path):
    src = make_mov(tmp_path / "a.mov", codec=[*H264, "-pix_fmt", "yuv420p"])
    video_convert.convert(src, tmp_path / "a.mp4")

    def picture(p):
        return _ffmpeg("-i", p, "-map", "0:v", "-c", "copy", "-bsf:v",
                       "h264_mp4toannexb", "-f", "h264", "-")
    assert picture(src) == picture(tmp_path / "a.mp4")


def test_h264_that_is_too_large_or_too_deep_is_not_just_copied(tmp_path):
    src = make_mov(tmp_path / "a.mov", codec=[*H264, "-pix_fmt", "yuv422p10le"])
    video_convert.convert(src, tmp_path / "a.mp4")
    assert "yuv420p(" in look_at(tmp_path / "a.mp4")


@pytest.mark.parametrize("codec", [HEVC, [*H264, "-pix_fmt", "yuv420p"]])
def test_where_it_was_shot_is_not_published(tmp_path, codec):
    src = make_mov(tmp_path / "a.mov", codec=codec)
    assert "+37.3318-122.0312" in look_at(src)

    video_convert.convert(src, tmp_path / "a.mp4")

    # Read, not searched for: an MP4 holds it as numbers, not as this text.
    seen = look_at(tmp_path / "a.mp4")
    assert "+37.33" not in seen and "location" not in seen


@pytest.mark.parametrize("codec", [HEVC, [*H264, "-pix_fmt", "yuv420p"]])
def test_a_video_shot_upright_stays_upright(tmp_path, codec):
    """A phone records sideways and notes which way up it was held."""
    flat = make_mov(tmp_path / "flat.mov", codec=codec)
    src = tmp_path / "a.mov"
    _ffmpeg("-display_rotation", "90", "-i", flat, "-c", "copy", "-f", "mov", src)

    video_convert.convert(src, tmp_path / "a.mp4")

    # As a player shows it: decoded, with the note applied.
    _ffmpeg("-i", tmp_path / "a.mp4", "-frames:v", "1", tmp_path / "f.png")
    assert "240x320" in look_at(tmp_path / "f.png")


def test_a_big_fast_video_comes_down_to_what_ebay_shows(tmp_path):
    src = make_mov(tmp_path / "a.mov", size="1920x1080", rate=60, seconds=0.2)
    video_convert.convert(src, tmp_path / "a.mp4")
    seen = look_at(tmp_path / "a.mp4")
    assert "1280x720" in seen and re.search(r"\b30 fps", seen)


def test_a_small_odd_sized_video_is_not_enlarged(tmp_path):
    src = make_mov(tmp_path / "a.mov", codec=[*H264, "-pix_fmt", "yuv444p"],
                   size="201x301")
    video_convert.convert(src, tmp_path / "a.mp4")
    assert re.search(r"\b200x(300|298|302)\b", look_at(tmp_path / "a.mp4"))


@pytest.mark.parametrize("audio,expected", [
    (None, False), (("-c:a", "pcm_s16le"), True)])
def test_no_sound_or_unusual_sound_is_fine(tmp_path, audio, expected):
    src = make_mov(tmp_path / "a.mov", audio=audio)
    video_convert.convert(src, tmp_path / "a.mp4")
    assert ("Audio: aac" in look_at(tmp_path / "a.mp4")) is expected


def test_a_playlist_dressed_as_a_mov_opens_nothing(tmp_path):
    """ffmpeg picks a reader by content if left to, and some of them fetch."""
    make_mov(tmp_path / "secret.mov")
    src = tmp_path / "a.mov"
    src.write_text("ffconcat version 1.0\nfile secret.mov\n")
    with pytest.raises(ebay_video.VideoError):
        video_convert.convert(src, tmp_path / "a.mp4")
    assert not (tmp_path / "a.mp4").exists()


def test_a_damaged_mov_fails_in_a_sentence_and_leaves_nothing(tmp_path):
    src = tmp_path / "a.mov"
    src.write_bytes(mp4_bytes(brand=b"qt  "))       # an index and no video
    with pytest.raises(ebay_video.VideoError) as told:
        video_convert.convert(src, tmp_path / "a.mp4")
    assert str(told.value).endswith(".") and "ffmpeg" not in str(told.value)
    assert [p.name for p in tmp_path.iterdir()] == ["a.mov"]


# --- adding one to a listing ---------------------------------------------------

@pytest.fixture
def later(shop, monkeypatch, tmp_path):  # noqa: F811
    """`shop`, with background work queued up: run it with later.pop()."""
    client, state = shop
    monkeypatch.setattr(main.config, "SESSIONS_DIR", tmp_path / "sessions")
    jobs: list = []
    monkeypatch.setattr(main.deps, "in_background",
                        lambda fn, *a, what="", **k: jobs.append(lambda: fn(*a, **k)))
    state["pushes"] = 0
    media = state["media"]

    def counted():
        state["pushes"] += 1
        return media()
    state["media"] = counted
    return client, state, jobs


def run(jobs):
    while jobs:
        jobs.pop(0)()


def add(client, data, name="IMG_0042.MOV"):
    return client.post(f"/api/listings/{SID}/video",
                       files={"file": (name, io.BytesIO(data), "video/quicktime")})


def video(client):
    return client.get(f"/api/listings/{SID}/video").json()["videos"][0]


def on_disk():
    return sorted(p.relative_to(storage.session_dir(SID)).as_posix()
                  for p in storage.session_dir(SID).rglob("*")
                  if p.is_file() and "video" in p.as_posix().split(SID)[-1])


@pytest.fixture
def mov(tmp_path):
    return make_mov(tmp_path / "phone.mov").read_bytes()


@pytest.mark.parametrize("name", ["IMG_0042.MOV", "renamed.mp4"])
def test_a_mov_is_taken_converted_and_sent_to_ebay(later, mov, name):
    client, state, jobs = later

    res = add(client, mov, name)

    assert res.status_code == 200, res.text
    shown = res.json()["videos"][0]
    assert shown["status"] == "CONVERTING" and "onvert" in shown["note"]
    assert shown["url"] == "", "the editor was given a player for a missing file"
    assert client.get(f"/media/{SID}/video/{shown['file']}").status_code == 404

    run(jobs)

    shown = video(client)
    assert shown["on_ebay"] and state["pushes"] == 1
    assert "Press Update Live Listing" in shown["note"]
    played = client.get(shown["url"])
    assert played.headers["content-type"] == "video/mp4"
    assert shown["size"] == len(played.content) != len(mov)
    assert on_disk() == [f"video/{shown['file']}"], "the original was left behind"


def test_an_update_during_the_conversion_says_so_and_the_next_one_has_it(later, mov):
    client, state, jobs = later
    add(client, mov)

    out = _update(client, state, price=15.0)

    assert out["published"] is True
    assert _ids(state["sent"][-1]) == [] and state["pushes"] == 0
    assert "still being converted" in out["message"]

    run(jobs)
    _update(client, state)
    assert _ids(state["sent"][-1]) == ["9001"]


@pytest.mark.parametrize("data,says", [
    (mp4_bytes(seconds=95, brand=b"qt  "), "one minute"),
    (mp4_bytes(brand=b"qt  ")[:20], "incomplete"),
    (b"", "empty"),
])
def test_what_can_be_refused_at_once_is(later, data, says):
    client, state, jobs = later
    res = add(client, data)
    assert res.status_code == 400 and says in res.text
    assert not state["row"]["listing"].get("videos")
    assert jobs == [] and on_disk() == []


def test_one_that_will_not_convert_says_so_and_can_be_removed(later):
    client, state, jobs = later
    add(client, mp4_bytes(brand=b"qt  "))
    run(jobs)

    shown = video(client)
    assert shown["status"] == "CONVERT_FAILED" and shown["url"] == ""
    assert "couldn't be converted" in shown["note"] and shown["message"]
    assert state["pushes"] == 0 and on_disk() == []
    # An update does not mistake it for a file that went missing.
    _update(client, state, price=15.0)
    assert state["pushes"] == 0

    client.delete(f"/api/listings/{SID}/video/{shown['file']}")
    assert state["row"]["listing"]["videos"] == []


def test_one_removed_while_it_converts_goes_nowhere(later, mov, monkeypatch):
    client, state, jobs = later
    name = add(client, mov).json()["videos"][0]["file"]
    real = video_convert.convert

    def removed_meanwhile(src, dest):
        real(src, dest)
        made = dest.read_bytes()
        client.delete(f"/api/listings/{SID}/video/{name}")
        dest.write_bytes(made)          # the MP4 lands just after the delete
    monkeypatch.setattr(video_convert, "convert", removed_meanwhile)
    run(jobs)

    assert state["row"]["listing"]["videos"] == []
    assert state["pushes"] == 0 and on_disk() == []


def test_asking_again_after_it_is_done_does_not_send_it_twice(later, mov):
    """A status check reads CONVERTING, the conversion finishes and eBay gives
    the video an id, and only then does the check's own request to convert run.
    It wiped the id and uploaded the video again."""
    client, state, jobs = later
    name = add(client, mov).json()["videos"][0]["file"]
    video(client)                       # the check, whose request waits its turn
    assert len(jobs) == 2
    run(jobs)

    assert state["pushes"] == 1
    assert state["row"]["listing"]["videos"][0]["ebay_video_id"] == "9001"
    main._convert_video(SID, name, "u1")
    assert state["row"]["listing"]["videos"][0]["ebay_video_id"] == "9001"


# --- the server stops halfway -------------------------------------------------

def test_a_restart_picks_the_conversion_up_again(later, mov, monkeypatch):
    client, state, jobs = later
    add(client, mov)
    jobs.clear()                                    # the process that had it died
    monkeypatch.setattr(main, "_PROCESS_STARTED", time.time() + 5)

    main._resume_video_conversions()

    assert state["row"]["listing"]["videos"][0]["ebay_video_id"] == "9001"
    assert on_disk() == [f"video/{state['row']['listing']['videos'][0]['file']}"]


def test_so_does_opening_the_listing(later, mov):
    client, state, jobs = later
    add(client, mov)
    jobs.clear()
    assert video(client)["status"] == "CONVERTING"
    run(jobs)
    assert video(client)["on_ebay"]


def test_a_conversion_that_keeps_taking_the_server_down_is_given_up(
        later, mov, monkeypatch):
    """Retried for ever at boot, one bad file would be a restart loop."""
    client, state, jobs = later
    name = add(client, mov).json()["videos"][0]["file"]
    for _ in range(main._VIDEO_CONVERT_TRIES):
        storage.count_video_try(storage.video_source_path(SID, name))
    monkeypatch.setattr(video_convert, "convert",
                        lambda *a: pytest.fail("tried once more"))
    run(jobs)
    assert video(client)["status"] == "CONVERT_FAILED" and on_disk() == []


def test_a_restart_clears_out_an_upload_that_never_finished(later, monkeypatch):
    left = storage.video_source_path(SID, "video_1.mp4")
    left.parent.mkdir(parents=True)
    left.write_bytes(b"half a file")
    main._resume_video_conversions()
    assert left.exists() is False or left.stat().st_mtime >= main._PROCESS_STARTED
    monkeypatch.setattr(main, "_PROCESS_STARTED", time.time() + 5)
    main._resume_video_conversions()
    assert on_disk() == []


# --- what the server has to spare ---------------------------------------------

def test_a_server_with_no_ffmpeg_says_what_to_do_instead(later, mov, monkeypatch):
    client, state, jobs = later
    monkeypatch.setattr(video_convert, "ffmpeg", lambda: None)
    res = add(client, mov)
    assert res.status_code == 400 and "Export it as .mp4" in res.text
    assert jobs == [] and on_disk() == []


def test_room_is_kept_for_both_copies(later, mov, monkeypatch):
    client, _state, _jobs = later
    monkeypatch.setattr(main, "reclaim_space", lambda *a, **k: 0)
    monkeypatch.setattr(main, "_VIDEO_DISK_HEADROOM", ebay_video.MAX_VIDEO_BYTES)
    free = {"bytes": ebay_video.MAX_VIDEO_BYTES}
    monkeypatch.setattr(main.storage, "disk_free_bytes", lambda: free["bytes"])
    monkeypatch.setattr(ebay_video, "MAX_VIDEO_BYTES", len(mov))
    monkeypatch.setattr(main, "_VIDEO_DISK_HEADROOM", len(mov))
    free["bytes"] = 2 * len(mov) - 1
    assert add(client, mov).status_code == 507
    free["bytes"] = 2 * len(mov)
    assert add(client, mov).status_code == 200
