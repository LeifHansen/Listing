"""A video's file name cannot be worked out from when it was added.

It was video_<epoch seconds>.mp4: anyone who knew roughly when a seller added
a video could try each second in turn. The name is minted by the server from
64 random bits, and is still one the media routes accept.
"""
from __future__ import annotations

import re

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")

from backend import main, storage  # noqa: E402


def test_a_video_name_is_random_hex_not_a_timestamp():
    names = {main._new_video_name() for _ in range(50)}
    assert len(names) == 50
    for name in names:
        assert re.fullmatch(r"video_[0-9a-f]{16}\.mp4", name), name


def test_the_media_routes_accept_the_name():
    assert storage._VIDEO_NAME_RE.fullmatch(main._new_video_name())
