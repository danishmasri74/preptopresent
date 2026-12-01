"""Scoring (spec §5): curves, categories and the golden file.

The golden file pins every metric, score and moment for a fixed synthetic talk. If a change to
scoring alters it, that change must bump SCORING_VERSION (spec §5); then regenerate with
`uv run python -m tests.test_scoring` and review the diff.
"""

import json
from dataclasses import asdict
from pathlib import Path
from typing import Any

import pytest

from app.analysis import scoring
from app.analysis import transcribe as tr
from tests.speech_fixtures import events, prosody_track, scribe_response

GOLDEN = Path(__file__).parent / "fixtures" / "scoring" / f"golden-{scoring.SCORING_VERSION}.json"

CONTENT = {
    "structure": {
        "opening": {"present": True, "t_s": 0, "note": ""},
        "roadmap": {"present": False, "t_s": 0, "note": ""},
        "signposting": {"present": True, "t_s": 32, "note": ""},
        "conclusion": {"present": True, "t_s": 47, "note": ""},
    },
    "criteria": [
        {"number": 1, "coverage": "covered", "t_s": 6, "note": ""},
        {"number": 2, "coverage": "partial", "t_s": 34, "note": ""},
        {"number": 3, "coverage": "not_assessable", "t_s": 0, "note": ""},
    ],
}


def golden_inputs() -> scoring.Inputs:
    return scoring.Inputs(
        duration_s=55.0,
        time_limit_s=60,
        session_type="full",
        audio_only=False,
        events=events(),
        budgets={1: 25, 2: 30},
        words=tr.parse(scribe_response(), 55.0).words,
        prosody=prosody_track(),
        content=CONTENT,
        rubric_weights={1: 40.0, 2: 40.0, 3: 20.0},
    )


def snapshot(result: scoring.Result) -> dict[str, Any]:
    return json.loads(json.dumps(asdict(result)))


def test_golden_output_is_unchanged() -> None:
    assert GOLDEN.exists(), (
        f"No golden file for scoring version {scoring.SCORING_VERSION}. "
        "Regenerate with `uv run python -m tests.test_scoring` and review it."
    )
    expected = json.loads(GOLDEN.read_text(encoding="utf-8"))
    assert snapshot(scoring.score_session(golden_inputs())) == expected, (
        "Scoring output changed: bump SCORING_VERSION and regenerate the golden file."
    )


@pytest.mark.parametrize(
    ("key", "value", "score"),
    [
        ("pace_wpm", 145, 100.0),
        ("pace_wpm", 110, 50.0),  # halfway between poor 90 and good 130
        ("pace_wpm", 230, 0.0),
        ("fillers_per_min", 2, 100.0),
        ("fillers_per_min", 5, 50.0),
        ("pitch_variety_st", 1.75, 50.0),
        ("total_time_ratio", 0.925, 100.0),
        ("total_time_ratio", 1.025, 50.0),
        ("pace_wpm", None, None),
    ],
)
def test_curve_is_flat_in_the_band_and_linear_outside(key: str, value: Any, score: Any) -> None:
    assert scoring.curve(key, value) == score


def test_overall_renormalises_without_body_and_content() -> None:
    inp = golden_inputs()
    inp.content = None
    scores = {s.category: s for s in scoring.score_session(inp).scores}
    assert scores["body"].status == "excluded" and scores["content"].status == "excluded"
    w = scoring.CONFIG["weights"]
    measured = ["voice", "language", "timing"]
    expected = sum(scores[c].value * w[c] for c in measured) / sum(w[c] for c in measured)
    assert scores["overall"].value == round(expected, 1)


def test_too_few_words_marks_speech_low_quality_and_unscored() -> None:
    inp = golden_inputs()
    inp.words = inp.words[:10]
    metrics = {m.key: m for m in scoring.score_session(inp).metrics if m.slide_index is None}
    assert metrics["pace_wpm"].quality == "low" and metrics["pace_wpm"].score is None
    scores = {s.category: s for s in scoring.score_session(inp).scores}
    assert scores["language"].status == "excluded"


def test_slide_range_drills_skip_content_and_use_the_planned_time() -> None:
    inp = golden_inputs()
    inp.session_type = "range"
    result = scoring.score_session(inp)
    metrics = {m.key: m for m in result.metrics if m.slide_index is None}
    assert metrics["structure_pct"].detail == {"reason": "drill"}
    assert metrics["total_time_ratio"].detail["target_s"] == 55  # budgets 25 + 30


def test_long_pause_next_to_a_slide_change_is_not_penalised() -> None:
    inp = golden_inputs()
    base = [m for m in scoring.score_session(inp).moments if m.kind == "long_pause"]
    assert len(base) == 1  # the 17.5 → 24 s gap, mid-slide
    inp.events = [*events(), {"t_ms": 20_000, "slide": 2, "kind": "enter"}]
    assert not [m for m in scoring.score_session(inp).moments if m.kind == "long_pause"]


if __name__ == "__main__":
    GOLDEN.parent.mkdir(parents=True, exist_ok=True)
    GOLDEN.write_text(
        json.dumps(snapshot(scoring.score_session(golden_inputs())), indent=2) + "\n",
        encoding="utf-8",
    )
    print(f"wrote {GOLDEN}")
