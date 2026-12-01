"""Metrics, scores and moments for a rehearsal (spec §5). Pure functions, no I/O.

Everything that decides a score lives in CONFIG under SCORING_VERSION. Changing any band,
weight or rule changes golden outputs and must bump the version (spec §5).

Inputs are the stored raw data (transcript words, prosody track, slide timeline, script budgets,
Claude's content check), so any session can be re-scored for a new version.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from statistics import pstdev
from typing import Any

SCORING_VERSION = "2026.1"

CONFIG: dict[str, Any] = {
    # Each metric: good band and the point where the score reaches 0 (spec §5.1, initial values).
    "metrics": {
        "pace_wpm": {"good": (130, 160), "poor": (90, 210)},
        "long_pauses_per_5min": {"good": (None, 1), "poor": (None, 5)},
        "pitch_variety_st": {"good": (2.5, None), "poor": (1.0, None)},
        "volume_sd_db": {"good": (None, 6), "poor": (None, 12)},
        "fillers_per_min": {"good": (None, 2), "poor": (None, 8)},
        "unclear_pct": {"good": (None, 5), "poor": (None, 20)},
        "total_time_ratio": {"good": (0.85, 1.0), "poor": (0.5, 1.05)},
        "slides_on_budget_pct": {"good": (80, None), "poor": (40, None)},
        "rubric_coverage_pct": {"good": (100, None), "poor": (40, None)},
        "structure_pct": {"good": (100, None), "poor": (25, None)},
    },
    "categories": {
        "voice": ["pace_wpm", "long_pauses_per_5min", "pitch_variety_st", "volume_sd_db"],
        "language": ["fillers_per_min", "unclear_pct"],
        "body": ["eye_contact_pct", "posture_pct", "gestures"],  # Phase 4 (vision)
        "content": ["rubric_coverage_pct", "structure_pct"],
        "timing": ["total_time_ratio", "slides_on_budget_pct"],
    },
    "weights": {"voice": 20, "language": 20, "body": 20, "content": 25, "timing": 15},
    "pause_excluded_s": 2.0,  # pauses longer than this don't count as speaking time
    "long_pause_s": 3.0,
    "slide_change_grace_s": 1.5,  # a long pause this close to a slide change isn't penalised
    "good_pause_s": (0.5, 2.0),
    "low_confidence": 0.6,
    "slide_over_budget": 1.25,
    "monotone_st": 1.5,
    "min_words": 40,
    "min_voiced_share": 0.2,
    "pitch_outlier_st": 8.0,
    "filler_cluster": {"window_s": 30.0, "count": 3},
    "fluent_stretch_s": 45.0,
    "slide_pace": {"min_s": 20.0, "fast": 180, "slow": 100},
}

STRUCTURE_PARTS = ("opening", "roadmap", "signposting", "conclusion")
COVERAGE_VALUE = {"covered": 1.0, "partial": 0.5, "missing": 0.0}


@dataclass
class Metric:
    key: str
    value: float | None
    score: float | None = None
    quality: str = "ok"
    slide_index: int | None = None
    detail: dict[str, Any] = field(default_factory=dict)


@dataclass
class Moment:
    t_ms: int
    kind: str
    polarity: str
    end_ms: int | None = None
    slide_index: int | None = None
    detail: dict[str, Any] = field(default_factory=dict)


@dataclass
class Score:
    category: str
    value: float | None
    status: str  # ok | excluded | low_confidence


@dataclass
class Inputs:
    duration_s: float
    time_limit_s: int
    session_type: str  # full | range
    audio_only: bool
    # [{"t_ms", "slide", "kind"}] (speaking time, pauses excluded)
    events: list[dict[str, Any]]
    # slide number → planned seconds (from the script), for the slides rehearsed
    budgets: dict[int, int]
    words: list[dict[str, Any]] | None = None
    prosody: dict[str, Any] | None = None  # {"hop_ms", "f0", "intensity"}
    content: dict[str, Any] | None = None  # Claude content check (structure, criteria)
    rubric_weights: dict[int, float] | None = None  # criterion number → weight


@dataclass
class Result:
    metrics: list[Metric]
    moments: list[Moment]
    scores: list[Score]
    version: str = SCORING_VERSION


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def curve(key: str, value: float | None) -> float | None:
    """100 inside the good band, falling linearly to 0 at the poor bound (spec §5.2)."""
    if value is None or math.isnan(value):
        return None
    spec = CONFIG["metrics"][key]
    (g_lo, g_hi), (p_lo, p_hi) = spec["good"], spec["poor"]
    if g_lo is not None and value < g_lo:
        if p_lo is None or value <= p_lo:
            return 0.0
        return round(100 * (value - p_lo) / (g_lo - p_lo), 1)
    if g_hi is not None and value > g_hi:
        if p_hi is None or value >= p_hi:
            return 0.0
        return round(100 * (p_hi - value) / (p_hi - g_hi), 1)
    return 100.0


def slide_spans(events: list[dict[str, Any]], end_ms: int) -> list[tuple[int, int, int]]:
    """(slide, start_ms, end_ms) per visit; pause/resume don't split (t_ms excludes pauses)."""
    enters = sorted((e for e in events if e["kind"] == "enter"), key=lambda e: e["t_ms"])
    spans: list[tuple[int, int, int]] = []
    for i, e in enumerate(enters):
        stop = enters[i + 1]["t_ms"] if i + 1 < len(enters) else end_ms
        if stop > e["t_ms"]:
            spans.append((int(e["slide"]), int(e["t_ms"]), int(min(stop, end_ms))))
    return spans


def slide_at(spans: list[tuple[int, int, int]], t_ms: float) -> int | None:
    for slide, start, stop in spans:
        if start <= t_ms < stop:
            return slide
    return spans[-1][0] if spans and t_ms >= spans[-1][2] else None


def r1(x: float) -> float:
    return round(x, 1)


# ---------------------------------------------------------------------------
# Timing (stage 1)
# ---------------------------------------------------------------------------


def timing_metrics(inp: Inputs) -> tuple[list[Metric], list[Moment]]:
    end_ms = int(inp.duration_s * 1000)
    spans = slide_spans(inp.events, end_ms)
    per_slide: dict[int, int] = {}
    first_enter: dict[int, int] = {}
    for slide, start, stop in spans:
        per_slide[slide] = per_slide.get(slide, 0) + stop - start
        first_enter.setdefault(slide, start)

    metrics: list[Metric] = []
    moments: list[Moment] = []

    # Total time against the limit (full runs) or the planned time (slide-range drills).
    planned = sum(inp.budgets.values())
    target = inp.time_limit_s if inp.session_type == "full" else planned
    if target > 0:
        ratio = inp.duration_s / target
        metrics.append(
            Metric(
                "total_time_ratio",
                round(ratio, 3),
                curve("total_time_ratio", ratio),
                detail={"duration_s": r1(inp.duration_s), "target_s": target},
            )
        )
    else:
        metrics.append(Metric("total_time_ratio", None, None, "low", detail={"reason": "no_plan"}))

    budgeted = {s: b for s, b in inp.budgets.items() if b > 0}
    over = CONFIG["slide_over_budget"]
    within = 0
    for slide in sorted(set(per_slide) | set(budgeted)):
        actual_s = per_slide.get(slide, 0) / 1000
        budget = budgeted.get(slide)
        ok = budget is not None and actual_s <= budget * over
        within += 1 if ok else 0
        metrics.append(
            Metric(
                "slide_time_s",
                r1(actual_s),
                None,
                slide_index=slide,
                detail={"budget_s": budget, "over_budget": budget is not None and not ok},
            )
        )
        if budget and actual_s > budget * over and slide in first_enter:
            moments.append(
                Moment(
                    first_enter[slide],
                    "slide_over_budget",
                    "needs_work",
                    slide_index=slide,
                    detail={"actual_s": r1(actual_s), "budget_s": budget},
                )
            )
        elif budget and abs(actual_s - budget) <= 0.1 * budget and slide in first_enter:
            moments.append(
                Moment(
                    first_enter[slide],
                    "slide_on_budget",
                    "positive",
                    slide_index=slide,
                    detail={"actual_s": r1(actual_s), "budget_s": budget},
                )
            )
    if budgeted:
        pct = 100 * within / len(budgeted)
        metrics.append(
            Metric(
                "slides_on_budget_pct",
                r1(pct),
                curve("slides_on_budget_pct", pct),
                detail={"slides": len(budgeted), "within": within},
            )
        )
    else:
        metrics.append(
            Metric("slides_on_budget_pct", None, None, "low", detail={"reason": "no_script"})
        )
    # Keep the positive slide moments to the best few.
    positives = [m for m in moments if m.kind == "slide_on_budget"][:3]
    moments = [m for m in moments if m.kind != "slide_on_budget"] + positives
    return metrics, moments


# ---------------------------------------------------------------------------
# Speech (stage 2)
# ---------------------------------------------------------------------------


def _gaps(words: list[dict[str, Any]]) -> list[tuple[float, float, int]]:
    """(start_s, length_s, index of the word before the gap)."""
    return [
        (words[i]["e"], words[i + 1]["s"] - words[i]["e"], i)
        for i in range(len(words) - 1)
        if words[i + 1]["s"] > words[i]["e"]
    ]


def speech_metrics(inp: Inputs) -> tuple[list[Metric], list[Moment]]:
    words = inp.words or []
    metrics: list[Metric] = []
    moments: list[Moment] = []
    end_ms = int(inp.duration_s * 1000)
    spans = slide_spans(inp.events, end_ms)
    changes_s = [e["t_ms"] / 1000 for e in inp.events if e["kind"] == "enter"]

    enough = len(words) >= CONFIG["min_words"]
    quality = "ok" if enough else "low"

    gaps = _gaps(words)
    long_gap = CONFIG["pause_excluded_s"]
    if words:
        span_s = words[-1]["e"] - words[0]["s"]
        speaking_s = max(span_s - sum(g for _, g, _ in gaps if g > long_gap), 1.0)
    else:
        speaking_s = 0.0
    speaking_min = speaking_s / 60
    spoken = [w for w in words if not w.get("f")]
    # Filler instances; "cont" is the second word of a phrase like "you know".
    fillers = [w for w in words if w.get("f") in ("acoustic", "discourse")]

    # Pace
    pace = len(spoken) / speaking_min if speaking_min > 0 else None
    metrics.append(
        Metric(
            "pace_wpm",
            None if pace is None else r1(pace),
            curve("pace_wpm", pace) if enough else None,
            quality,
            detail={"words": len(spoken), "speaking_s": r1(speaking_s)},
        )
    )

    # Fillers
    fpm = len(fillers) / speaking_min if speaking_min > 0 else None
    acoustic = sum(1 for w in fillers if w["f"] == "acoustic")
    metrics.append(
        Metric(
            "fillers_per_min",
            None if fpm is None else round(fpm, 2),
            curve("fillers_per_min", fpm) if enough else None,
            quality,
            detail={
                "count": len(fillers),
                "acoustic": acoustic,
                "discourse": len(fillers) - acoustic,
            },
        )
    )

    # Long pauses (not at a slide change) and good pauses at sentence ends (advisory)
    grace = CONFIG["slide_change_grace_s"]
    long_pauses = []
    good_pauses = 0
    g_lo, g_hi = CONFIG["good_pause_s"]
    for start, length, i in gaps:
        if length >= CONFIG["long_pause_s"]:
            near_change = any(start - grace <= c <= start + length + grace for c in changes_s)
            if not near_change:
                long_pauses.append((start, length))
        elif g_lo <= length <= g_hi and words[i]["w"].rstrip().endswith((".", "?", "!")):
            good_pauses += 1
    per5 = len(long_pauses) / (inp.duration_s / 300) if inp.duration_s > 0 else None
    metrics.append(
        Metric(
            "long_pauses_per_5min",
            None if per5 is None else round(per5, 2),
            curve("long_pauses_per_5min", per5) if enough else None,
            quality,
            detail={"count": len(long_pauses)},
        )
    )
    metrics.append(Metric("good_pauses", float(good_pauses), None, quality))
    for start, length in long_pauses:
        t = int(start * 1000)
        moments.append(
            Moment(
                t,
                "long_pause",
                "needs_work",
                end_ms=int((start + length) * 1000),
                slide_index=slide_at(spans, t),
                detail={"seconds": r1(length)},
            )
        )

    # Clarity: share of words the transcriber was unsure of, grouped into segments to review
    low = CONFIG["low_confidence"]
    unclear = [w for w in spoken if w["c"] < low]
    pct = 100 * len(unclear) / len(spoken) if spoken else None
    metrics.append(
        Metric(
            "unclear_pct",
            None if pct is None else r1(pct),
            curve("unclear_pct", pct) if enough else None,
            quality,
            detail={"count": len(unclear)},
        )
    )
    run: list[dict[str, Any]] = []
    for w in [*words, None]:
        if w is not None and not w.get("f") and w["c"] < low:
            run.append(w)
            continue
        if len(run) >= 2:
            t = int(run[0]["s"] * 1000)
            moments.append(
                Moment(
                    t,
                    "unclear",
                    "needs_work",
                    end_ms=int(run[-1]["e"] * 1000),
                    slide_index=slide_at(spans, t),
                    detail={"text": " ".join(x["w"] for x in run)[:200]},
                )
            )
        run = []

    # Filler clusters and the longest fluent stretch
    window = CONFIG["filler_cluster"]["window_s"]
    need = CONFIG["filler_cluster"]["count"]
    i = 0
    while i < len(fillers):
        j = i
        while j + 1 < len(fillers) and fillers[j + 1]["s"] - fillers[i]["s"] <= window:
            j += 1
        if j - i + 1 >= need:
            t = int(fillers[i]["s"] * 1000)
            moments.append(
                Moment(
                    t,
                    "filler_cluster",
                    "needs_work",
                    end_ms=int(fillers[j]["e"] * 1000),
                    slide_index=slide_at(spans, t),
                    detail={"count": j - i + 1, "words": [f["w"] for f in fillers[i : j + 1]]},
                )
            )
            i = j + 1
        else:
            i += 1
    if words and enough:
        marks = [words[0]["s"], *(f["s"] for f in fillers), words[-1]["e"]]
        best = max(range(len(marks) - 1), key=lambda k: marks[k + 1] - marks[k])
        length = marks[best + 1] - marks[best]
        if length >= CONFIG["fluent_stretch_s"]:
            t = int(marks[best] * 1000)
            moments.append(
                Moment(
                    t,
                    "fluent_stretch",
                    "positive",
                    end_ms=int(marks[best + 1] * 1000),
                    slide_index=slide_at(spans, t),
                    detail={"seconds": r1(length)},
                )
            )

    # Per-slide pace and fillers
    sp = CONFIG["slide_pace"]
    for slide, start, stop in spans:
        in_slide = [w for w in words if start <= w["s"] * 1000 < stop]
        n_fillers = sum(1 for w in in_slide if w.get("f") in ("acoustic", "discourse"))
        seconds = (stop - start) / 1000
        if not in_slide:
            continue
        said = [w for w in in_slide if not w.get("f")]
        wpm = len(said) / (seconds / 60) if seconds > 0 else 0.0
        metrics.append(
            Metric(
                "slide_pace_wpm",
                r1(wpm),
                None,
                slide_index=slide,
                detail={"fillers": n_fillers, "seconds": r1(seconds)},
            )
        )
        if seconds >= sp["min_s"] and enough and (wpm > sp["fast"] or wpm < sp["slow"]):
            moments.append(
                Moment(
                    start,
                    "pace_fast" if wpm > sp["fast"] else "pace_slow",
                    "needs_work",
                    end_ms=stop,
                    slide_index=slide,
                    detail={"wpm": r1(wpm)},
                )
            )

    # Voice: pitch variety and loudness consistency over speech
    metrics += _voice_metrics(inp, words)
    return metrics, moments


def _in_speech_frames(words: list[dict[str, Any]], hop_s: float, n: int) -> list[int]:
    frames: list[int] = []
    for w in words:
        a = max(int(w["s"] / hop_s), 0)
        b = min(int(w["e"] / hop_s) + 1, n)
        frames.extend(range(a, b))
    return sorted(set(frames))


def _voice_metrics(inp: Inputs, words: list[dict[str, Any]]) -> list[Metric]:
    pro = inp.prosody
    if not pro or not words:
        return [
            Metric("pitch_variety_st", None, None, "low", detail={"reason": "no_audio"}),
            Metric("volume_sd_db", None, None, "low", detail={"reason": "no_audio"}),
        ]
    hop_s = pro["hop_ms"] / 1000
    f0: list[float | None] = pro["f0"]
    db: list[float] = pro["intensity"]
    frames = _in_speech_frames(words, hop_s, len(f0))
    voiced = [f0[i] for i in frames if f0[i] is not None]
    out: list[Metric] = []

    share = len(voiced) / len(frames) if frames else 0.0
    if len(voiced) >= 50 and share >= CONFIG["min_voiced_share"]:
        ordered = sorted(voiced)
        median = ordered[len(ordered) // 2]
        lim = CONFIG["pitch_outlier_st"]
        kept = [v for v in voiced if abs(v - median) <= lim]  # drop octave jumps
        sd = pstdev(kept) if len(kept) > 1 else 0.0
        out.append(
            Metric(
                "pitch_variety_st",
                round(sd, 2),
                curve("pitch_variety_st", sd),
                detail={"monotone": sd < CONFIG["monotone_st"], "voiced_share": round(share, 2)},
            )
        )
    else:
        out.append(
            Metric(
                "pitch_variety_st",
                None,
                None,
                "low",
                detail={"reason": "little_voiced_speech", "voiced_share": round(share, 2)},
            )
        )

    levels = [db[i] for i in frames if db[i] > 0]
    if len(levels) >= 50:
        sd_db = pstdev(levels)
        out.append(Metric("volume_sd_db", round(sd_db, 2), curve("volume_sd_db", sd_db)))
    else:
        out.append(Metric("volume_sd_db", None, None, "low", detail={"reason": "too_quiet"}))
    return out


# ---------------------------------------------------------------------------
# Content (from Claude's structured check) and scores
# ---------------------------------------------------------------------------


def content_metrics(inp: Inputs) -> tuple[list[Metric], list[Moment]]:
    c = inp.content
    if not c or inp.session_type != "full":
        reason = "drill" if inp.session_type != "full" else "unavailable"
        return [
            Metric("rubric_coverage_pct", None, None, "low", detail={"reason": reason}),
            Metric("structure_pct", None, None, "low", detail={"reason": reason}),
        ], []

    metrics: list[Metric] = []
    moments: list[Moment] = []
    weights = inp.rubric_weights or {}
    judged = [
        cr
        for cr in c.get("criteria", [])
        if cr.get("coverage") in COVERAGE_VALUE and weights.get(cr.get("number"), 0) > 0
    ]
    if judged:
        total = sum(weights[cr["number"]] for cr in judged)
        got = sum(weights[cr["number"]] * COVERAGE_VALUE[cr["coverage"]] for cr in judged)
        pct = 100 * got / total
        metrics.append(
            Metric(
                "rubric_coverage_pct",
                r1(pct),
                curve("rubric_coverage_pct", pct),
                detail={
                    "criteria": len(judged),
                    "covered": sum(1 for cr in judged if cr["coverage"] == "covered"),
                },
            )
        )
    else:
        reason = "no_rubric" if not weights else "not_assessable"
        metrics.append(Metric("rubric_coverage_pct", None, None, "low", detail={"reason": reason}))

    structure = c.get("structure") or {}
    present = [p for p in STRUCTURE_PARTS if (structure.get(p) or {}).get("present")]
    pct = 100 * len(present) / len(STRUCTURE_PARTS)
    metrics.append(
        Metric(
            "structure_pct",
            r1(pct),
            curve("structure_pct", pct),
            detail={p: p in present for p in STRUCTURE_PARTS},
        )
    )
    # Praise an opening only near the start and a conclusion only near the end.
    quarter = inp.duration_s / 4
    for part, lo, hi in (
        ("opening", 0.0, quarter),
        ("conclusion", inp.duration_s - quarter, inp.duration_s),
    ):
        info = structure.get(part) or {}
        t_s = info.get("t_s")
        if info.get("present") and isinstance(t_s, int | float) and lo <= t_s <= hi:
            moments.append(Moment(int(t_s * 1000), f"clear_{part}", "positive"))
    return metrics, moments


def category_scores(metrics: list[Metric], audio_only: bool) -> list[Score]:
    by_key: dict[str, Metric] = {m.key: m for m in metrics if m.slide_index is None}
    out: list[Score] = []
    weighted = 0.0
    weight_sum = 0.0
    for category, keys in CONFIG["categories"].items():
        if category == "body":
            # Body tracking arrives in Phase 4; audio-only runs never have it.
            out.append(Score("body", None, "excluded"))
            continue
        vals = [
            by_key[k].score
            for k in keys
            if k in by_key and by_key[k].quality == "ok" and by_key[k].score is not None
        ]
        if not vals:
            out.append(Score(category, None, "excluded"))
            continue
        value = round(sum(vals) / len(vals), 1)
        out.append(Score(category, value, "ok"))
        weighted += value * CONFIG["weights"][category]
        weight_sum += CONFIG["weights"][category]
    overall = round(weighted / weight_sum, 1) if weight_sum else None
    out.append(Score("overall", overall, "ok" if overall is not None else "excluded"))
    return out


def score_session(inp: Inputs) -> Result:
    t_metrics, t_moments = timing_metrics(inp)
    s_metrics, s_moments = speech_metrics(inp) if inp.words is not None else ([], [])
    c_metrics, c_moments = content_metrics(inp)
    metrics = t_metrics + s_metrics + c_metrics
    moments = sorted(t_moments + s_moments + c_moments, key=lambda m: (m.t_ms, m.kind))
    return Result(metrics=metrics, moments=moments, scores=category_scores(metrics, inp.audio_only))
