"""What a seller reads says what happened, not which company was asked.

The review step, the upload progress line and the errors behind them used to
name the search provider in every sentence ("Asking Google what this is…",
"Couldn't reach Google"). The owner asked for that name out of the copy. These
are the sentences the SERVER writes for the seller -- a lookup's `reason`, and
the message an AI failure is answered with -- each of which the app shows as
it comes. The AI failures still say which of the two AI accounts has the
problem, by the model's name, because "the AI request failed" once sent an
operator to check the wrong key.

Prompts to the models, log lines, environment variable names and the
operator's diagnostics are not copy and are not covered here.
"""
from __future__ import annotations

import pytest

from backend import config
from backend.services import google_ai, google_lookup

PROVIDER = "google"


def _reasons(monkeypatch):
    out = []
    monkeypatch.setattr(google_lookup, "enabled", lambda: False)
    out.append(google_lookup.lookup("https://example.com/a.jpg")["reason"])
    monkeypatch.setattr(google_lookup, "enabled", lambda: True)
    out.append(google_lookup.lookup("")["reason"])

    def boom(*a, **k):
        raise RuntimeError("no network here")
    monkeypatch.setattr(google_lookup.httpx, "get", boom)
    monkeypatch.setattr(config, "SERPAPI_KEY", "k", raising=False)
    out.append(google_lookup.lookup("https://example.com/a.jpg")["reason"])
    out.append(google_lookup.parse({"error": "nothing"}, "")["reason"])
    out.append(google_lookup.parse({"text_blocks": []}, "")["reason"])
    return out


def test_a_lookup_that_failed_says_so_without_naming_the_provider(monkeypatch):
    reasons = _reasons(monkeypatch)
    assert len(reasons) == 5 and all(reasons)
    for reason in reasons:
        assert PROVIDER not in reason.lower(), reason


@pytest.mark.parametrize("status,text", [
    (429, "quota exceeded"), (403, "API key not valid"), (503, "overloaded"),
    (None, "connect timed out"), (400, "bad request"),
])
def test_an_ai_failure_names_the_model_not_its_maker(status, text):
    code, message = google_ai.error_message(google_ai.GoogleAIError(text, status))
    assert code >= 400
    assert PROVIDER not in message.lower(), message
    assert "Gemini" in message, message


def test_a_refused_photo_is_explained_without_the_makers_name():
    payload = {"promptFeedback": {"blockReason": "SAFETY"}}
    with pytest.raises(google_ai.GoogleAIRefused) as err:
        google_ai._blocked(payload)
    assert PROVIDER not in str(err.value).lower()
