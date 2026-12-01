"""Transcription with ElevenLabs Scribe (architecture §5.3, stage 2), plus filler tagging.

Scribe keeps filler words ("um", "uh") unless `no_verbatim` is set, returns each word with start
and end times and a log probability, and attaches punctuation to the word text. We store a
compact word list: {"w": text, "s": start, "e": end, "c": confidence, "f": filler kind or None}.

AI_MODE=mock returns a made-up transcript sized to the audio, so the pipeline runs with no key
and no cost. Mock transcripts are stored with model "mock".
"""

import logging
import math
import re
from dataclasses import dataclass
from typing import Any

import httpx

from app.config import Settings

log = logging.getLogger("worker.transcribe")

URL = "https://api.elevenlabs.io/v1/speech-to-text"
MODEL = "scribe_v3"
PROVIDER = "elevenlabs"
MOCK_MODEL = "mock"
# USD per audio hour (batch), plus the keyterm surcharge (elevenlabs.io/pricing/api, 2026-12).
PRICE_PER_HOUR = 0.20
KEYTERM_PRICE_PER_HOUR = 0.05
# Over 100 keyterms adds a 20 s minimum billable duration; we never need that many.
MAX_KEYTERMS = 100
TIMEOUT_S = 300.0

ACOUSTIC_FILLERS = {"um", "umm", "uh", "uhh", "uhm", "er", "erm", "err", "hmm", "hm", "mm", "ah"}
_KEYTERM_BAD = re.compile(r"[<>{}\[\]\\]")
_STRIP = re.compile(r"^[^\w']+|[^\w']+$")


class TranscribeError(Exception):
    def __init__(self, code: str, message: str, *, retryable: bool) -> None:
        super().__init__(message)
        self.code = code
        self.retryable = retryable


@dataclass(frozen=True)
class Transcript:
    text: str
    words: list[dict[str, Any]]
    language_code: str | None
    model: str
    audio_seconds: float

    @property
    def provider(self) -> str:
        return "mock" if self.model == MOCK_MODEL else PROVIDER

    def cost_usd(self, keyterms: int) -> float:
        if self.model == MOCK_MODEL:
            return 0.0
        rate = PRICE_PER_HOUR + (KEYTERM_PRICE_PER_HOUR if keyterms else 0.0)
        return round(self.audio_seconds / 3600 * rate, 5)


def clean_keyterms(candidates: list[str]) -> list[str]:
    """Slide titles and script keywords → terms Scribe accepts (≤ 50 chars, ≤ 5 words)."""
    out: list[str] = []
    seen: set[str] = set()
    for raw in candidates:
        term = " ".join(_KEYTERM_BAD.sub(" ", raw or "").split())
        if not term or len(term) > 50 or len(term.split()) > 5 or len(term) < 3:
            continue
        key = term.lower()
        if key not in seen:
            seen.add(key)
            out.append(term)
        if len(out) >= MAX_KEYTERMS:
            break
    return out


def transcribe(
    audio: bytes,
    *,
    settings: Settings,
    keyterms: list[str],
    audio_seconds: float,
    client: httpx.Client | None = None,
) -> Transcript:
    if settings.ai_mode == "mock":
        return mock_transcript(audio_seconds)
    if settings.elevenlabs_api_key is None:
        raise TranscribeError("not_configured", "ELEVENLABS_API_KEY is not set", retryable=False)

    data: dict[str, str | list[str]] = {
        "model_id": MODEL,
        "language_code": "en",
        "timestamps_granularity": "word",
        "tag_audio_events": "false",
        "diarize": "false",
    }
    if keyterms:
        data["keyterms"] = keyterms  # a repeated form field
    own = client is None
    client = client or httpx.Client(timeout=TIMEOUT_S)
    try:
        response = client.post(
            URL,
            headers={"xi-api-key": settings.elevenlabs_api_key.get_secret_value()},
            data=data,
            files={"file": ("audio.webm", audio, "audio/webm")},
        )
    except httpx.TransportError as exc:
        raise TranscribeError("provider_unreachable", str(exc), retryable=True) from exc
    finally:
        if own:
            client.close()

    if response.status_code == 429 or response.status_code >= 500:
        raise TranscribeError("provider_busy", f"ElevenLabs {response.status_code}", retryable=True)
    if response.status_code != 200:
        # Never log the request (it carries the key); the body is a validation message.
        raise TranscribeError(
            "provider_rejected",
            f"ElevenLabs {response.status_code}: {response.text[:300]}",
            retryable=False,
        )
    return parse(response.json(), audio_seconds)


def parse(body: dict[str, Any], audio_seconds: float) -> Transcript:
    """Scribe response → our compact word list with fillers tagged."""
    words: list[dict[str, Any]] = []
    for item in body.get("words") or []:
        if item.get("type") != "word":
            continue  # spacing and audio events
        text = (item.get("text") or "").strip()
        start, end = item.get("start"), item.get("end")
        if not text or start is None or end is None:
            continue
        logprob = item.get("logprob")
        confidence = 1.0 if logprob is None else math.exp(min(0.0, float(logprob)))
        words.append(
            {
                "w": text,
                "s": round(float(start), 3),
                "e": round(float(max(end, start)), 3),
                "c": round(confidence, 3),
                "f": None,
            }
        )
    tag_fillers(words)
    duration = float(body.get("audio_duration_secs") or audio_seconds)
    return Transcript(
        text=body.get("text") or " ".join(w["w"] for w in words),
        words=words,
        language_code=body.get("language_code"),
        model=MODEL,
        audio_seconds=round(duration, 2),
    )


def norm(text: str) -> str:
    return _STRIP.sub("", text.lower())


def _ends_sentence(text: str) -> bool:
    return text.rstrip().endswith((".", "?", "!"))


def tag_fillers(words: list[dict[str, Any]]) -> None:
    """Marks fillers in place: f = "acoustic" (um, uh) or "discourse" (rule-based, spec §5.1);
    "cont" marks the second word of a two-word filler, which counts once.

    Discourse fillers are judged from punctuation and position, which keeps scoring
    deterministic: "like" set off by commas, "you know" not followed by what/how/that,
    "basically" and "literally", and "so" opening a sentence after a previous one.
    """
    for i, word in enumerate(words):
        term = norm(word["w"])
        prev = words[i - 1] if i > 0 else None
        nxt = words[i + 1] if i + 1 < len(words) else None
        if term in ACOUSTIC_FILLERS:
            word["f"] = "acoustic"
        elif term in {"basically", "literally"}:
            word["f"] = "discourse"
        elif term == "like":
            set_off = word["w"].rstrip().endswith(",") or (
                prev is not None and prev["w"].rstrip().endswith(",")
            )
            if set_off:
                word["f"] = "discourse"
        elif term == "know" and prev is not None and norm(prev["w"]) == "you":
            if prev["w"].rstrip().endswith((",", ".", "?")):
                continue  # "...you. Know..." is two sentences
            following = norm(nxt["w"]) if nxt else ""
            if following not in {"what", "how", "that", "why", "where", "when", "who", "if"}:
                prev["f"] = "discourse"
                word["f"] = "cont"  # second word of "you know": one filler, not two
        elif term == "so" and prev is not None and _ends_sentence(prev["w"]):
            word["f"] = "discourse"


# ---------------------------------------------------------------------------
# Mock transcript
# ---------------------------------------------------------------------------

_MOCK_SENTENCES = [
    "Good morning everyone, today I will present my final year project.",
    "Um, the problem we looked at is how students prepare for presentations.",
    "Our first objective was to measure delivery in an objective way.",
    "So, the method combines speech analysis with feedback on content.",
    "We tested it with a small group of students over four weeks.",
    "The results show that, uh, confidence improved after three rehearsals.",
    "To conclude, practice with clear feedback helps students improve.",
]


def mock_transcript(audio_seconds: float) -> Transcript:
    """Steady ~140 wpm speech with a few fillers and one long pause, for screens and tests."""
    words: list[dict[str, Any]] = []
    t, k = 0.5, 0
    end = max(audio_seconds - 1.0, 1.0)
    while t < end:
        sentence = _MOCK_SENTENCES[k % len(_MOCK_SENTENCES)].split()
        for token in sentence:
            if t >= end:
                break
            words.append({"w": token, "s": round(t, 3), "e": round(t + 0.3, 3), "c": 0.95})
            t += 60 / 140
        t += 0.6 if k % 5 != 4 else 3.5  # sentence gap; every fifth one is a long pause
        k += 1
    for w in words:
        w["f"] = None
    tag_fillers(words)
    return Transcript(
        text=" ".join(w["w"] for w in words),
        words=words,
        language_code="en",
        model=MOCK_MODEL,
        audio_seconds=round(audio_seconds, 2),
    )
