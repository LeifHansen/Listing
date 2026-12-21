"""Every setting of the AI guard has a line in .env.example, and the line is
the default.

An operator learns what to set from .env.example, and copies it to start a
.env: a line there that differed from the code's default would quietly
change the limits, the budget or the switches of whoever copied it.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CONFIG = ROOT / "backend" / "config.py"
EXAMPLE = ROOT / ".env.example"

_READS = re.compile(r'(?:getenv|_env_int|_env_money|env_float|_env_limits|'
                    r'_env_pair)\(\s*"([A-Z][A-Z0-9_]*)"')


def _settings() -> list[str]:
    """The names the AI guard's block of config.py reads."""
    source = CONFIG.read_text(encoding="utf-8")
    block = source.split("# --- AI guard:", 1)[1].split("# --- Config warnings", 1)[0]
    return sorted(set(_READS.findall(block)))


def _example() -> dict[str, str]:
    return dict(re.findall(r"^([A-Z][A-Z0-9_]*)=(.*)$",
                           EXAMPLE.read_text(encoding="utf-8"), re.M))


def test_the_block_is_found_and_reads_what_it_should():
    names = _settings()
    for expected in ("AI_ENABLED", "AI_CONSENT_REQUIRED", "AI_MONTHLY_BUDGET_USD",
                     "AI_LIMIT_DRAFT", "REQUEST_MAX_UPLOAD_BYTES",
                     "UPLOAD_LIMIT_MB"):
        assert expected in names


def test_each_setting_has_a_line_in_the_env_example():
    example = _example()
    assert [name for name in _settings() if name not in example] == []


_SNAPSHOT = """
import json
from backend import config
names = [n for n in dir(config) if n.startswith(("AI_", "REQUEST_MAX_",
         "SHELF_SCAN_", "UPLOAD_LIMIT_", "SERPAPI_COST_"))]
print(json.dumps({n: getattr(config, n) for n in sorted(names)}, default=str))
"""


def _config_with(tmp_path, extra: dict[str, str]) -> dict:
    env = {k: v for k, v in os.environ.items() if k not in _settings()}
    env.update(DATA_DIR=str(tmp_path / "data"), SECRET_KEY="test-secret",
               DATABASE_URL="", **extra)
    out = subprocess.run([sys.executable, "-c", _SNAPSHOT], cwd=ROOT, env=env,
                         capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, out.stderr[-2000:]
    return json.loads(out.stdout.strip().splitlines()[-1])


def test_each_line_is_the_default(tmp_path):
    example = _example()
    copied = {name: example[name] for name in _settings() if name in example}
    defaults = _config_with(tmp_path, {})
    assert {"AI_LIMITS", "AI_ENABLED", "UPLOAD_LIMIT_MB"} <= set(defaults)
    assert _config_with(tmp_path, copied) == defaults
    # And the comparison can tell: a line that is not the default shows.
    assert _config_with(tmp_path, {**copied, "AI_LIMIT_SCAN": "1,2,3"}) != defaults
