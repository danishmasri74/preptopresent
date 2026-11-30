import json
from contextlib import contextmanager
from types import SimpleNamespace
from typing import Any
from uuid import uuid4

import pytest

from app import ai
from app.config import Settings
from app.context import JobContext
from app.edit_segment import mock_edit
from app.jobs import dispatch
from app.prompts import generate_script as prompt

SLIDE = {"index": 2, "title": "Methodology", "text": "Methodology Agile sprints.", "notes": ""}
CRITERIA = [
    {"id": uuid4(), "name": "Methodology", "weight": 60, "description": ""},
    {"id": uuid4(), "name": "Results", "weight": 40, "description": ""},
]
EXTRA_CRITERION = {"id": uuid4(), "name": "Limitations", "description": "Discusses limits."}


def test_mock_edits() -> None:
    kp = "- one two three\n- four five six\n- seven eight nine"
    assert mock_edit("shorten", kp, "key_points", SLIDE, None)["text"].count("\n") == 1
    conv = mock_edit("conversational", "It is good. We are done.", "full", SLIDE, None)["text"]
    assert conv == "So, it's good. We're done."
    cover = mock_edit("cover_criterion", kp, "key_points", SLIDE, EXTRA_CRITERION)["text"]
    assert cover.endswith("- How this shows limitations: [add your point]")
    regen = mock_edit("regenerate", kp, "key_points", SLIDE, None)["text"]
    assert regen == "- Agile sprints"  # neither an opening nor a closing slide


def test_edit_task_text_has_current_script_and_instruction() -> None:
    text = prompt.edit_task_text(
        style="key_points",
        tone="formal",
        slide_index=2,
        budget_seconds=45,
        instruction="cover_criterion",
        current_script=[{"slide_index": 1, "text": "- hi"}, {"slide_index": 2, "text": "<b>x"}],
        criterion=EXTRA_CRITERION,
    )
    assert '<segment slide="2">&lt;b&gt;x</segment>' in text
    assert "only the segment for slide 2" in text and "about 45 seconds" in text
    assert "<criterion>Limitations: Discusses limits.</criterion>" in text
    assert "<coverage_note>" not in text
    noted = prompt.edit_task_text(
        style="full",
        tone="formal",
        slide_index=2,
        budget_seconds=45,
        instruction="cover_criterion",
        current_script=[],
        criterion={**EXTRA_CRITERION, "coverage_note": "No <limits> named."},
    )
    assert "<coverage_note>No &lt;limits&gt; named.</coverage_note>" in noted


class FakeConn:
    def __init__(self, status: str | None = "pending", criterion: bool = True) -> None:
        self.segment = {
            "id": uuid4(),
            "user_id": uuid4(),
            "script_id": uuid4(),
            "slide_index": 2,
            "text": "- one two three\n- four five six\n- seven eight nine",
            "budget_seconds": 45,
            "criteria_ids": [CRITERIA[0]["id"]],
            "est_seconds": 30,
            "edit_status": status,
            "deck_id": uuid4(),
            "rubric_id": uuid4(),
            "style": "key_points",
            "tone": "formal",
            "title": "FYP defence",
        }
        self.criterion = criterion
        self.calls: list[tuple[str, Any]] = []

    def execute(self, sql: str, params: Any = None) -> SimpleNamespace:
        q = " ".join(sql.split())
        self.calls.append((q, params))
        one: Any = None
        many: list[Any] = []
        if q.startswith("select g.id, g.user_id"):
            one = self.segment
        elif q.startswith("select index, title, body_text, notes from public.slides"):
            many = [
                {"index": 1, "title": "Welcome", "body_text": "Welcome", "notes": ""},
                {"index": 2, "title": "Methodology", "body_text": SLIDE["text"], "notes": ""},
            ]
        elif q.startswith("select id, name, weight, description from public.rubric_criteria"):
            many = CRITERIA
        elif q.startswith("select id, name, description"):
            one = EXTRA_CRITERION if self.criterion else None
        elif q.startswith("select slide_index, text from public.script_segments"):
            many = [
                {"slide_index": 1, "text": "- hi"},
                {"slide_index": 2, "text": self.segment["text"]},
            ]
        elif q.startswith("update public.script_segments set text"):
            one = {"id": self.segment["id"]}
        return SimpleNamespace(fetchone=lambda: one, fetchall=lambda: many)

    @contextmanager
    def transaction(self):  # noqa: ANN201
        yield

    def saved(self) -> Any:
        ((_, params),) = [
            c for c in self.calls if c[0].startswith("update public.script_segments set text")
        ]
        return params


def _run(
    conn: FakeConn,
    settings: Settings,
    instruction: str = "shorten",
    client: Any = None,
    criterion_id: Any = None,
) -> dict[str, Any]:
    payload = {"segment_id": str(conn.segment["id"]), "instruction": instruction}
    if criterion_id:
        payload["criterion_id"] = str(criterion_id)
    ctx = JobContext(
        conn=conn,
        max_attempts=3,
        extra={"settings": settings, "ai_client": client, "job_id": uuid4()},
    )
    return dispatch("edit_script_segment", payload, ctx)


MOCK = Settings(ai_mode="mock", _env_file=None)
LIVE = Settings(ai_mode="live", anthropic_api_key="test-key", _env_file=None)


def test_mock_shorten_scales_the_estimate_and_keeps_criteria() -> None:
    conn = FakeConn()
    assert _run(conn, MOCK) == {"status": "done", "instruction": "shorten"}
    text, _keywords, est, criteria_ids, _id = conn.saved()
    assert text.count("\n") == 1 and est == 20  # 2 of 3 lines → 2/3 of 30 s
    assert criteria_ids == [CRITERIA[0]["id"]]


def test_cover_criterion_adds_the_criterion() -> None:
    conn = FakeConn()
    assert (
        _run(conn, MOCK, "cover_criterion", criterion_id=EXTRA_CRITERION["id"])["status"] == "done"
    )
    assert EXTRA_CRITERION["id"] in conn.saved()[3]


def test_cover_criterion_the_user_does_not_own_fails() -> None:
    conn = FakeConn(criterion=False)
    result = _run(conn, MOCK, "cover_criterion", criterion_id=uuid4())
    assert result == {"status": "failed", "error_code": "criterion_missing"}


def test_only_pending_segments_are_edited() -> None:
    assert _run(FakeConn(status=None), MOCK) == {"skipped": "not_pending"}


def test_unknown_instructions_are_rejected() -> None:
    with pytest.raises(ValueError):
        _run(FakeConn(), MOCK, "translate")


def test_live_edit_reuses_the_cached_deck_and_logs_usage() -> None:
    answer = {
        "text": "- Agile, four sprints\n- Study with [your sample size] students",
        "keywords": ["agile"],
        "est_seconds": 25,
        "criteria": [1, 2, 5],
    }
    response = SimpleNamespace(
        model="claude-opus-5-5",
        stop_reason="end_turn",
        content=[SimpleNamespace(type="text", text=json.dumps(answer))],
        usage=SimpleNamespace(
            input_tokens=200,
            output_tokens=150,
            cache_read_input_tokens=3000,
            cache_creation_input_tokens=0,
        ),
    )
    requests: list[dict[str, Any]] = []
    client = SimpleNamespace(
        beta=SimpleNamespace(
            messages=SimpleNamespace(create=lambda **kw: requests.append(kw) or response)
        )
    )
    conn = FakeConn()
    assert _run(conn, LIVE, "shorten", client)["status"] == "done"

    req = requests[0]
    deck, task = req["messages"][0]["content"]
    # Same system prompt and deck block as drafting, so the cached prefix matches.
    assert req["system"] == prompt.SYSTEM and deck["cache_control"] == {"type": "ephemeral"}
    assert deck["text"].startswith('<deck title="FYP defence">')
    assert "noticeably shorter" in task["text"]
    text, keywords, est, criteria_ids, _ = conn.saved()
    assert est == 25 and criteria_ids == [CRITERIA[0]["id"], CRITERIA[1]["id"]]  # 5 dropped
    usage = [p for q, p in conn.calls if q.startswith("insert into public.usage_events")]
    assert usage and usage[0][3] == prompt.EDIT_PROMPT_VERSION
    assert usage[0][-1] == pytest.approx((200 * 4 + 150 * 20 + 3000 * 0.2) / 1_000_000)


def test_failed_edits_mark_the_segment() -> None:
    response = SimpleNamespace(
        model="claude-opus-5-5",
        stop_reason="refusal",
        content=[],
        usage=SimpleNamespace(
            input_tokens=1,
            output_tokens=0,
            cache_read_input_tokens=0,
            cache_creation_input_tokens=0,
        ),
    )
    client = SimpleNamespace(
        beta=SimpleNamespace(messages=SimpleNamespace(create=lambda **_: response))
    )
    conn = FakeConn()
    assert _run(conn, LIVE, "regenerate", client) == {"status": "failed", "error_code": "refused"}
    assert any(
        q.startswith("update public.script_segments set edit_status = 'failed'")
        for q, _ in conn.calls
    )
    assert ai.MOCK_MODEL == "mock"
