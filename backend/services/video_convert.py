"""A .mov, made into the MP4 eBay's Media API takes.

A phone or a Mac hands over a .mov, and renaming it is not enough: eBay wants
MP4 holding H.264, and an iPhone records HEVC, usually in HDR. So this
rewrites the file with ffmpeg, in one of two ways:

  * Already H.264 (a screen recording, an iPhone set to "Most Compatible"):
    the picture is copied across untouched. No quality lost, under a second.
  * Anything else: re-encoded to H.264 at up to 720p and 30 frames a second.
    720p because that is the largest size eBay plays back, and because this
    runs on a small shared machine: 1080p costs nearly twice the CPU for
    pixels no buyer is shown.

Three things a conversion has to get right that are easy to miss:

  * HDR has to be mapped down to ordinary colour. Re-encoded without that,
    the item comes out grey and washed, which on a listing is misdescribing
    it.
  * A phone writes WHERE the video was shot into the file. For a seller that
    is their home, and the MP4 is public. No metadata is carried over.
  * The file came from a stranger. ffmpeg is told it is a QuickTime file and
    may open nothing but local files, so a crafted one cannot pass itself off
    as a playlist and have the server fetch something.

It takes seconds to minutes, so it never runs inside a request; see
main._convert_video for who calls it and what happens after a restart.
"""
from __future__ import annotations

import os
import re
import subprocess
import tempfile
import threading
from pathlib import Path
from typing import Optional

from ..config import log
from . import ebay_video

# The short side, so a portrait phone video is 720 wide and not 405.
MAX_SHORT_SIDE = 720
MAX_FPS = 30
# An H.264 file is copied as it is up to this size; above it, re-encoded.
_COPY_SHORT_SIDE = 1080
# Not a performance target. A minute of 4K takes a few minutes of CPU, and
# Fly slows a shared machine that has used up its burst to an eighth of a
# core; this only has to be longer than that and still end a hung process.
_TIMEOUT = 45 * 60
# One at a time, for the same machine: two 4K decodes are 800MB of its 2GB.
_one_at_a_time = threading.Lock()

# Last in line for the CPU, so a conversion never makes the app slow to
# answer (Fly replaces a machine whose health check goes unanswered), and
# first to go if memory runs out, so the kernel ends this and not the app.
_YIELDING = ["/bin/sh", "-c",
             "{ echo 1000 > /proc/self/oom_score_adj; } 2>/dev/null; "
             'exec nice -n 19 "$@"', "sh"]

_HDR = ("arib-std-b67", "smpte2084")


def ffmpeg() -> Optional[str]:
    """The ffmpeg to run, or None when this install has none.

    It comes with the imageio-ffmpeg wheel, so the tests, a laptop and
    production run the same build.
    """
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except (ImportError, RuntimeError) as exc:
        log.warning("video: no ffmpeg here, so .mov can't be converted (%s)", exc)
        return None


def _input(path: Path) -> list[str]:
    return ["-f", "mov", "-protocol_whitelist", "file", "-i", str(path)]


def _describe(exe: str, path: Path) -> dict:
    """What is in the file: {"copy": bool, "hdr": transfer or "", "audio":
    stream number or None, "aac": bool}. Read from what `ffmpeg -i` prints,
    because the wheel has no ffprobe."""
    out = subprocess.run([exe, "-hide_banner", "-nostdin", *_input(path)],
                         capture_output=True, timeout=60, check=False)
    text = out.stderr.decode("utf-8", "replace")
    streams = re.findall(r"^\s*Stream #0:(\d+)[^\n]*?: (Video|Audio): (\w+)([^\n]*)",
                         text, re.M)
    video = next((s for s in streams if s[1] == "Video"), None)
    if video is None:
        raise ebay_video.VideoError(
            "There's no picture in that file that we could read.")
    _, _, codec, rest = video
    size = re.search(r"\b(\d{2,5})x(\d{2,5})\b", rest)
    short = min(int(size[1]), int(size[2])) if size else 0
    hdr = next((t for t in _HDR if t in rest), "")
    # The first track with a codec ffmpeg knows. A new iPhone adds a second,
    # spatial one in a format of Apple's own, which is listed as "none".
    audio = next((s for s in streams if s[1] == "Audio"
                  and s[2] not in ("none", "unknown")), None)
    return {
        "copy": bool(codec == "h264" and not hdr
                     and re.search(r"\byuvj?420p\b", rest)
                     and 0 < short <= _COPY_SHORT_SIDE),
        "hdr": hdr,
        "audio": int(audio[0]) if audio else None,
        "aac": bool(audio and audio[2] == "aac"),
    }


def _filters(hdr: str) -> str:
    n = MAX_SHORT_SIDE
    chain = [
        # First, so a 60fps video is not scaled and mapped twice over.
        f"fps='min(source_fps,{MAX_FPS})'",
        # Never enlarged, and always an even number of pixels (H.264's rule).
        f"scale=w='if(gt(iw,ih),-2,trunc(min({n},iw)/2)*2)'"
        f":h='if(gt(iw,ih),trunc(min({n},ih)/2)*2,-2)'",
    ]
    if hdr:
        chain += [
            f"setparams=color_primaries=bt2020:color_trc={hdr}:colorspace=bt2020nc",
            # 203 nits is what HDR calls plain white (ITU-R BT.2408), so white
            # stays white and only what is brighter than that is rolled off.
            "zscale=t=linear:npl=203", "format=gbrpf32le", "zscale=p=bt709",
            "tonemap=mobius:desat=0", "zscale=t=bt709:m=bt709:r=tv",
        ]
    return ",".join([*chain, "format=yuv420p"])


def _command(exe: str, src: Path, out: Path, what: dict) -> list[str]:
    cmd = [exe, "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
           "-threads", "1", "-filter_threads", "1", *_input(src),
           # Named one by one: a phone's file also has tracks of sensor data.
           "-map", "0:v:0"]
    if what["audio"] is not None:
        cmd += ["-map", f"0:{what['audio']}"]
        cmd += (["-c:a", "copy"] if what["aac"]
                else ["-c:a", "aac", "-b:a", "128k", "-ac", "2"])
    if what["copy"]:
        cmd += ["-c:v", "copy"]
    else:
        cmd += ["-vf", _filters(what["hdr"]),
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "21",
                # Bounds the file: a minute is then never near eBay's 150MB.
                "-maxrate", "8M", "-bufsize", "16M", "-threads", "1"]
    # Just past the limit, so a file that did not state its length is stopped
    # there and then refused for it, not converted for an hour.
    return [*cmd, "-t", str(ebay_video.MAX_VIDEO_SECONDS + 1),
            "-map_metadata", "-1", "-map_chapters", "-1",
            "-movflags", "+faststart", "-f", "mp4", str(out)]


def convert(src: Path, dest: Path) -> None:
    """Write `src` to `dest` as an MP4 eBay takes. `dest` appears only once it
    is complete. Raises VideoError, with a sentence for the seller."""
    exe = ffmpeg()
    if not exe:
        raise ebay_video.VideoError(
            "This server can't convert .mov video. Export it as .mp4 (H.264) "
            "and add that.")
    part = src.with_suffix(".part")
    with _one_at_a_time:
        try:
            what = _describe(exe, src)
            # stderr to a file: a damaged video can print megabytes of it.
            with tempfile.TemporaryFile() as err:
                done = subprocess.run(
                    [*_YIELDING, *_command(exe, src, part, what)],
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                    stderr=err, timeout=_TIMEOUT, check=False)
                if done.returncode:
                    err.seek(max(0, err.seek(0, os.SEEK_END) - 600))
                    log.warning("video: ffmpeg exit %s on %s (%s): %s",
                                done.returncode, src.name, what,
                                err.read().decode("utf-8", "replace").strip())
                    raise ebay_video.VideoError(
                        "We couldn't convert that .mov.")
            refusal = ebay_video.check(part)
            if refusal:
                raise ebay_video.VideoError(refusal)
            dest.parent.mkdir(parents=True, exist_ok=True)
            os.replace(part, dest)
        except (OSError, subprocess.TimeoutExpired) as exc:
            log.warning("video: couldn't convert %s: %s", src.name, exc)
            raise ebay_video.VideoError("We couldn't convert that .mov.") from exc
        finally:
            part.unlink(missing_ok=True)
