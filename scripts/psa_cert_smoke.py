"""Read-only check that this server's PSA token works: look up cert numbers
you choose, through the same adapter the app uses, and print what came back.

    # On the server, where the token already is (recommended):
    fly ssh console -C "python3 /app/scripts/psa_cert_smoke.py 12345678"

    # Anywhere else, with the token in the environment (never on the
    # command line, where it lands in shell history):
    python3 scripts/psa_cert_smoke.py 12345678 87654321

What it does: one GET per cert number to
https://api.psacard.com/publicapi/cert/GetByCertNumber/{cert}, with the
token in the Authorization header -- the app's own request, timeout, retry
and daily budget (services/cards/psa.py). It writes nothing, lists nothing
and publishes nothing; each call counts toward PSA's daily allowance for the
token (about 100 on the free tier), so it takes five cert numbers at most.

What it prints: whether a token is configured (yes/no), each lookup's
status, and the record's identifying fields. Never the token, its length or
any part of it, and never the raw response.

Exit status: 0 when PSA answered every lookup (matched, not found or
invalid are all answers); 1 when the token is missing or refused, PSA is
rate-limiting or unreachable; 2 for bad usage. Not a pytest file on purpose
(it spends real calls), so CI never runs it.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from backend import config  # noqa: E402
from backend.services.cards import psa  # noqa: E402

SHOWN = ("cert_number", "year", "brand", "category", "card_number", "subject",
         "variety", "card_grade", "grade_description", "population",
         "population_higher", "spec_id")
ANSWERS = {psa.MATCHED, psa.NOT_FOUND, psa.INVALID}
MAX_CERTS = 5


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Look up PSA cert numbers with this server's token (read-only).")
    parser.add_argument("certs", nargs="+", help="PSA certification numbers")
    args = parser.parse_args()
    if len(args.certs) > MAX_CERTS:
        print(f"At most {MAX_CERTS} cert numbers per run: each one spends a call "
              "from PSA's daily allowance.", file=sys.stderr)
        return 2

    configured = config.psa_ready()
    print(f"PSA token configured: {'yes' if configured else 'no'}")
    if not configured:
        print("Set PSA_API_TOKEN (a Fly secret in production) and run this again.")
        return 1

    ok = True
    for raw in args.certs:
        answer = psa.lookup(raw)
        print(f"\ncert {answer.cert_number or raw[:20]}: {answer.status}")
        if answer.message:
            print(f"  {answer.message}")
        for name in SHOWN:
            value = answer.record.get(name)
            if value not in (None, ""):
                print(f"  {name}: {value}")
        ok = ok and answer.status in ANSWERS

    health = psa.health()
    print(f"\ncalls today (this process): {health.get('calls_today', 0)}"
          f"  paused: {health.get('paused_for') or 'no'}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
