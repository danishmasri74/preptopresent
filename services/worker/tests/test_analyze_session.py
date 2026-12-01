"""analyze_session job (F-30): stages, reuse on retry, failures, and the coaching-notes guard."""

import json
from contextlib import contextmanager
from types import SimpleNamespace
from typing import Any
from uuid import uuid4

import httpx

from app.analyze_session import clean_feedback
from app.config import Settings
from app.context import JobContext
from app.jobs import dispatch
from tests.speech_fixtures import scribe_response, webm_tone

MOCK = Settings(ai_mode="mock", _env_file=None)
LIVE = Settings(ai_mode="live", elevenlabs_api_key="k", anthropic_api_key="k", _env_file=None)


class FakeConn:
    """Answers the job's queries by their first words; records every statement."""

    def __init__(self, *, analysis: str = "queued", transcript: Any = None) -> None:
        self.session_id = uuid4()
        self.user_id = uuid4()
        self.analysis = analysis
        self.transcript = transcript
        self.calls: list[tuple[str, Any]] = []
        self.next_id = 0

    def execute(self, sql: str, params: Any = None) -> SimpleNamespace:
        q = " ".join(sql.split())
        self.calls.append((q, params))
        one: Any = None
        many: list[Any] = []
        if q.startswith("select s.*, m.audio_path"):
            one = {
                "id": self.session_id,
                "user_id": self.user_id,
                "project_id": uuid4(),
                "deck_id": uuid4(),
                "script_id": uuid4(),
                "type": "full",
                "slide_from": None,
                "slide_to": None,
                "duration_s": 62,
                "time_limit_s": 120,
                "audio_only": False,
                "audio_path": "u/s/audio.webm",
                "audio_status": "ready",
                "analysis_status": self.analysis,
            }
        elif q.startswith("select t_ms, slide_index, kind from public.slide_events"):
            many = [
                {"t_ms": 0, "slide_index": 1, "kind": "enter"},
                {"t_ms": 30_000, "slide_index": 2, "kind": "enter"},
            ]
        elif q.startswith("select index, title from public.slides"):
            many = [{"index": 1, "title": "Problem"}, {"index": 2, "title": "Method"}]
        elif q.startswith("select slide_index, budget_seconds, keywords"):
            many = [
                {"slide_index": 1, "budget_seconds": 30, "keywords": ["feedback"]},
                {"slide_index": 2, "budget_seconds": 30, "keywords": []},
            ]
        elif q.startswith("select words from public.transcripts"):
            one = {"words": self.transcript} if self.transcript is not None else None
        elif q.startswith("select hop_ms, f0, intensity from public.prosody_tracks"):
            one = (
                {"hop_ms": 20, "f0": [10.0] * 3000, "intensity": [60.0] * 3000}
                if self.transcript is not None
                else None
            )
        elif q.startswith("select id from public.rubrics"):
            one = {"id": uuid4()}
        elif q.startswith("select name, description, weight from public.rubric_criteria"):
            many = [
                {"name": "Problem", "description": "", "weight": 50},
                {"name": "Method", "description": "", "weight": 50},
            ]
        elif q.startswith("select phase, confidence from public.session_checkins"):
            many = [{"phase": "pre", "confidence": 3}]
        elif q.startswith("insert into public.moments"):
            self.next_id += 1
            one = {"id": self.next_id}
        return SimpleNamespace(fetchone=lambda: one, fetchall=lambda: many)

    @contextmanager
    def transaction(self):  # noqa: ANN201
        yield

    def ran(self, prefix: str) -> list[Any]:
        return [p for q, p in self.calls if q.startswith(prefix)]


class FakeStorage:
    def __init__(self, data: bytes) -> None:
        self.data = data
        self.downloads: list[str] = []

    def from_(self, bucket: str) -> "FakeStorage":
        assert bucket == "recordings"
        return self

    def download(self, path: str) -> bytes:
        self.downloads.append(path)
        return self.data


AUDIO = webm_tone(62.0)


def _run(
    conn: FakeConn,
    settings: Settings,
    *,
    attempt: int = 1,
    stt: Any = None,
    ai_client: Any = None,
) -> tuple[dict[str, Any], FakeStorage]:
    storage = FakeStorage(AUDIO)
    ctx = JobContext(
        conn=conn,
        supabase=SimpleNamespace(storage=storage),
        attempt=attempt,
        max_attempts=3,
        extra={"settings": settings, "job_id": uuid4(), "stt_client": stt, "ai_client": ai_client},
    )
    return dispatch("analyze_session", {"session_id": str(conn.session_id)}, ctx), storage


def _stages(conn: FakeConn) -> list[tuple[str, str]]:
    return [(p[0][0], p[1]) for p in conn.ran("update public.session_analysis set stages")]


def test_mock_run_fills_every_stage_in_order() -> None:
    conn = FakeConn()
    result, storage = _run(conn, MOCK)
    assert result["status"] == "ready" and isinstance(result["overall"], float)
    assert _stages(conn) == [
        ("timing", "running"),
        ("timing", "done"),
        ("speech", "running"),
        ("speech", "done"),
        ("coaching", "running"),
        ("coaching", "done"),
    ]
    assert storage.downloads == ["u/s/audio.webm"]
    # Raw data kept for re-scoring; results written; session marked ready with its version.
    assert conn.ran("insert into public.transcripts")[0][5:7] == ("mock", "mock")
    assert conn.ran("insert into public.prosody_tracks")
    assert {p[2] for p in conn.ran("insert into public.scores")} >= {"overall", "body"}
    assert conn.ran("update public.sessions set status = 'ready'")[0][0] == "2026.1"
    # Mock answers are never billed.
    assert not conn.ran("insert into public.usage_events")


def test_retry_reuses_the_saved_transcript_and_never_downloads_again() -> None:
    words = [
        {"w": f"word{i}", "s": i * 0.4, "e": i * 0.4 + 0.3, "c": 1.0, "f": None} for i in range(140)
    ]
    conn = FakeConn(transcript=words)
    result, storage = _run(conn, MOCK)
    assert result["status"] == "ready"
    assert storage.downloads == [] and not conn.ran("insert into public.transcripts")


def test_finished_analysis_is_not_redone() -> None:
    conn = FakeConn(analysis="ready")
    assert _run(conn, MOCK)[0] == {"skipped": "already_ready"}


def _stt(body: dict[str, Any], status: int = 200) -> httpx.Client:
    return httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(status, json=body)))


def test_silence_fails_with_no_speech() -> None:
    conn = FakeConn()
    result, _ = _run(conn, LIVE, stt=_stt({"text": "", "words": [], "language_code": "eng"}))
    assert result == {"status": "failed", "error_code": "no_speech"}
    assert conn.ran("update public.sessions set status = 'failed'")
    # Transcription was still paid for, so it is logged.
    assert conn.ran("insert into public.usage_events")[0][3] == "elevenlabs"


def test_provider_outage_retries_then_fails_on_the_last_attempt() -> None:
    conn = FakeConn()
    try:
        _run(conn, LIVE, stt=_stt({}, status=503))
        raise AssertionError("expected a retry")
    except Exception as exc:  # noqa: BLE001
        assert getattr(exc, "retryable", False)
    last = FakeConn()
    result, _ = _run(last, LIVE, attempt=3, stt=_stt({}, status=503))
    assert result == {"status": "failed", "error_code": "transcribe_failed"}


class RefusingClaude:
    """Claude declines every request (stop_reason refusal)."""

    def __init__(self) -> None:
        self.beta = SimpleNamespace(messages=SimpleNamespace(create=self.create))
        self.calls = 0

    def create(self, **_: Any) -> SimpleNamespace:
        self.calls += 1
        return SimpleNamespace(
            model="claude-opus-5-5",
            stop_reason="refusal",
            content=[],
            usage=SimpleNamespace(
                input_tokens=10,
                output_tokens=0,
                cache_read_input_tokens=0,
                cache_creation_input_tokens=0,
            ),
        )


def test_claude_failures_still_leave_a_scored_report() -> None:
    conn = FakeConn()
    claude = RefusingClaude()
    result, _ = _run(conn, LIVE, stt=_stt(scribe_response()), ai_client=claude)
    assert result["status"] == "ready" and claude.calls == 2  # content, then feedback
    assert ("coaching", "failed") in _stages(conn)
    content_score = [p for p in conn.ran("insert into public.scores") if p[2] == "content"]
    assert content_score[0][4] == "excluded"
    assert conn.ran("update public.session_analysis set status = 'ready'")


def test_coaching_notes_keep_two_of_each_and_only_real_references() -> None:
    raw = {
        "summary": "  Good   pacing overall. ",
        "strengths": [
            {"title": "Steady pace", "detail": "134 wpm.", "moment_id": 1},
            {"title": "Clear close", "detail": "x", "moment_id": 999},
            {"title": "Third", "detail": "x", "moment_id": 0},
        ],
        "focus_areas": [
            {"title": "Fillers", "detail": "x", "next_action": "y", "moment_id": 2, "slide": 9},
            {"title": "", "detail": "x", "next_action": "y", "moment_id": 0, "slide": 1},
        ],
    }
    out = clean_feedback(raw, [{"id": 1}, {"id": 2}], {1, 2})
    assert out["summary"] == "Good pacing overall."
    assert [s["moment_id"] for s in out["strengths"]] == [1, None]
    assert out["focus_areas"] == [
        {"title": "Fillers", "detail": "x", "next_action": "y", "moment_id": 2, "slide": None}
    ]
    json.dumps(out)
