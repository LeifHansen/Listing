"""Every setting account recovery reads has a line in .env.example.

An operator learns what to set from .env.example. APP_ENV was read -- it is
what makes a blank mail provider an honest refusal on a production server
that is not on Fly, instead of reset links printed to the server's log --
but appeared nowhere in it.
"""
from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SETTINGS = ("APP_ENV", "MAIL_PROVIDER", "MAIL_FROM", "MAIL_API_KEY",
            "SMTP_HOST", "SMTP_PORT", "SMTP_USERNAME", "SMTP_PASSWORD",
            "SUPPORT_EMAIL", "PUBLIC_APP_ORIGIN", "PASSWORD_RESET_TTL_MINUTES",
            "MAIL_MAX_PER_WINDOW", "SECRET_KEY", "TOKEN_ENCRYPTION_KEY")


def test_each_setting_has_a_line_in_the_env_example():
    lines = set(re.findall(r"^([A-Z][A-Z0-9_]*)=",
                           (ROOT / ".env.example").read_text(), re.M))
    assert [name for name in SETTINGS if name not in lines] == []


def test_the_list_names_settings_the_config_reads():
    source = (ROOT / "backend" / "config.py").read_text()
    assert [name for name in SETTINGS if f'"{name}"' not in source] == []
