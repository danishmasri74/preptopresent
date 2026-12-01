"""Synthetic rehearsal data for analysis tests: no real voices or recordings in the repo."""

import io
from typing import Any

import av
import numpy as np

# A made-up talk: two slides, a few fillers, one long pause and two unclear words.
_SCRIPT = [
    (0.5, "Good morning everyone."),
    (2.5, "Um, today I will talk about rehearsal feedback."),
    (6.0, "First, the problem."),
    (8.0, "Students, like, rarely get objective feedback, you know, before they present."),
    (14.0, "So we built a tool that listens and measures delivery."),
    # long pause here (17.5 → 24.0, mid-slide)
    (24.0, "Uh, the tool measures pace, fillers and pauses."),
    (28.5, "It also checks timing against your plan."),
    (32.0, "Next, the method."),  # slide 2 starts at 32 s
    (34.0, "We tested it with twelve students over four weeks."),
    (38.5, "Uh, each student rehearsed three times."),
    (42.5, "Erm, results show fewer filler words over time."),
    (47.0, "To conclude, practice with clear feedback works."),
    (51.0, "Thank you for listening."),
]


def scribe_response() -> dict[str, Any]:
    """The shape ElevenLabs Scribe returns: words, spacing and an audio event."""
    words: list[dict[str, Any]] = []
    for start, sentence in _SCRIPT:
        t = start
        for i, token in enumerate(sentence.split()):
            low = token.strip(".,").lower() in {"rarely", "get"}
            words.append(
                {
                    "text": token,
                    "type": "word",
                    "start": round(t, 3),
                    "end": round(t + 0.28, 3),
                    "logprob": -1.2 if low else -0.02,
                    "speaker_id": None,
                }
            )
            if i < len(sentence.split()) - 1:
                words.append({"text": " ", "type": "spacing", "start": t + 0.28, "end": t + 0.35})
            t += 0.36
    words.insert(5, {"text": "(laughs)", "type": "audio_event", "start": 2.0, "end": 2.4})
    return {
        "language_code": "eng",
        "language_probability": 0.99,
        "text": " ".join(s for _, s in _SCRIPT),
        "words": words,
        "audio_duration_secs": 55.0,
    }


def prosody_track(seconds: float = 55.0, hop_ms: int = 20) -> dict[str, Any]:
    """Pitch gliding ±3 semitones around 10 st, loudness steady with a small wobble."""
    n = int(seconds * 1000 / hop_ms)
    t = np.arange(n) * hop_ms / 1000
    f0 = 10 + 3 * np.sin(2 * np.pi * t / 4)
    voiced = (np.sin(2 * np.pi * t * 1.7) > -0.6).tolist()
    db = 65 + 3 * np.sin(2 * np.pi * t / 2.5)
    return {
        "hop_ms": hop_ms,
        "f0": [round(float(v), 2) if ok else None for v, ok in zip(f0, voiced, strict=True)],
        "intensity": [round(float(v), 1) for v in db],
    }


def events() -> list[dict[str, Any]]:
    return [
        {"t_ms": 0, "slide": 1, "kind": "enter"},
        {"t_ms": 32_000, "slide": 2, "kind": "enter"},
    ]


def webm_tone(seconds: float, hz: float = 200.0) -> bytes:
    """A WebM/Opus clip like the browser records (mono, 48 kHz): a steady tone."""
    buf = io.BytesIO()
    container = av.open(buf, "w", format="webm")
    stream = container.add_stream("libopus", rate=48_000)
    stream.layout = "mono"
    t = np.arange(int(48_000 * seconds)) / 48_000
    x = (0.3 * np.sin(2 * np.pi * hz * t)).astype(np.float32)
    for i in range(0, len(x), 960):
        frame = av.AudioFrame.from_ndarray(x[i : i + 960].reshape(1, -1), "flt", "mono")
        frame.sample_rate = 48_000
        for packet in stream.encode(frame):
            container.mux(packet)
    for packet in stream.encode(None):
        container.mux(packet)
    container.close()
    return buf.getvalue()
