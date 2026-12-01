"""Transcription parsing, filler tagging, audio decoding and prosody (F-30)."""

import json

import httpx
import pytest

from app.analysis import audio, prosody
from app.analysis import transcribe as tr
from app.config import Settings
from tests.speech_fixtures import scribe_response, webm_tone

LIVE = Settings(ai_mode="live", elevenlabs_api_key="test-key", _env_file=None)


def _words(text: str) -> list[dict]:
    out = [
        {"w": w, "s": i * 0.4, "e": i * 0.4 + 0.3, "c": 1.0, "f": None}
        for i, w in enumerate(text.split())
    ]
    tr.tag_fillers(out)
    return out


def _fillers(text: str) -> list[tuple[str, str]]:
    return [(w["w"], w["f"]) for w in _words(text) if w["f"]]


def test_acoustic_fillers_are_tagged() -> None:
    assert _fillers("Um, I think, uh, erm we should hmm start.") == [
        ("Um,", "acoustic"),
        ("uh,", "acoustic"),
        ("erm", "acoustic"),
        ("hmm", "acoustic"),
    ]


def test_discourse_fillers_follow_the_rules() -> None:
    # "like" only when set off by commas; real comparisons stay.
    assert _fillers("It was, like, really hard.") == [("like,", "discourse")]
    assert _fillers("It looks like a graph.") == []
    # "you know" as a filler, but not "you know what/how".
    assert _fillers("We, you know, tested it.") == [("you", "discourse"), ("know,", "cont")]
    assert _fillers("Do you know how it works?") == []
    # "so" opening a sentence after another one; not "so" mid-sentence.
    assert _fillers("That is the plan. So we built it.") == [("So", "discourse")]
    assert _fillers("It was so good.") == []
    assert _fillers("Basically it works.") == [("Basically", "discourse")]


def test_parse_keeps_words_only_with_confidence() -> None:
    t = tr.parse(scribe_response(), 55.0)
    assert t.model == tr.MODEL and t.provider == "elevenlabs" and t.audio_seconds == 55.0
    assert all(set(w) == {"w", "s", "e", "c", "f"} for w in t.words)
    assert "(laughs)" not in [w["w"] for w in t.words] and " " not in [w["w"] for w in t.words]
    low = [w["w"] for w in t.words if w["c"] < 0.6]
    assert low == ["rarely", "get"]
    kinds = sorted({w["f"] for w in t.words if w["f"]})
    assert kinds == ["acoustic", "cont", "discourse"]


def test_keyterms_are_cleaned_and_capped() -> None:
    terms = tr.clean_keyterms(
        ["Methodology", "methodology", "A", "[x] PrepToPresent", "one two three four five six"]
        + [f"Term {i}" for i in range(200)]
    )
    assert terms[:2] == ["Methodology", "x PrepToPresent"]
    assert "one two three four five six" not in terms and "A" not in terms
    assert len(terms) == tr.MAX_KEYTERMS


def _client(handler) -> httpx.Client:  # noqa: ANN001
    return httpx.Client(transport=httpx.MockTransport(handler))


def test_transcribe_sends_the_documented_request() -> None:
    seen: dict = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["url"] = str(request.url)
        seen["key"] = request.headers.get("xi-api-key")
        seen["body"] = request.content
        return httpx.Response(200, json=scribe_response())

    t = tr.transcribe(
        b"audio",
        settings=LIVE,
        keyterms=["Methodology", "SUS"],
        audio_seconds=55.0,
        client=_client(handler),
    )
    assert seen["url"] == tr.URL and seen["key"] == "test-key"
    body = seen["body"].decode("latin-1")
    for field in ('name="model_id"', "scribe_v3", 'name="timestamps_granularity"', "word"):
        assert field in body
    assert body.count('name="keyterms"') == 2
    assert len(t.words) > 50 and t.cost_usd(2) == round(55 / 3600 * 0.25, 5)


@pytest.mark.parametrize(("status", "retryable"), [(429, True), (503, True), (422, False)])
def test_transcribe_errors_say_whether_to_retry(status: int, retryable: bool) -> None:
    client = _client(lambda r: httpx.Response(status, json={"detail": "nope"}))
    with pytest.raises(tr.TranscribeError) as err:
        tr.transcribe(b"a", settings=LIVE, keyterms=[], audio_seconds=1, client=client)
    assert err.value.retryable is retryable
    assert "test-key" not in str(err.value)


def test_transcribe_without_a_key_fails_cleanly() -> None:
    no_key = Settings(ai_mode="live", _env_file=None)
    with pytest.raises(tr.TranscribeError) as err:
        tr.transcribe(b"a", settings=no_key, keyterms=[], audio_seconds=1)
    assert err.value.code == "not_configured" and not err.value.retryable


def test_mock_transcript_is_sized_to_the_audio() -> None:
    t = tr.mock_transcript(90.0)
    assert t.model == "mock" and t.provider == "mock" and t.cost_usd(5) == 0
    assert 150 < len(t.words) < 230 and t.words[-1]["e"] <= 90
    assert any(w["f"] for w in t.words)
    json.dumps(t.words)  # storable as-is


def test_decode_and_prosody_on_a_recorded_tone() -> None:
    samples = audio.decode(webm_tone(3.0, hz=200.0))
    assert abs(samples.size / audio.SAMPLE_RATE - 3.0) < 0.1
    p = prosody.analyse(samples, audio.SAMPLE_RATE)
    voiced = [v for v in p.f0 if v is not None]
    # 200 Hz is exactly one octave (12 semitones) above the 100 Hz reference.
    assert len(voiced) > 0.8 * len(p.f0) and all(abs(v - 12.0) < 0.2 for v in voiced)
    assert len(p.intensity) == len(p.f0) and max(p.intensity) > 50


def test_decode_rejects_files_that_are_not_audio() -> None:
    with pytest.raises(audio.AudioError):
        audio.decode(b"definitely not a webm file")
