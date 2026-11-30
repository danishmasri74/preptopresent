"""edit_script_segment job: rewrite one slide's script on request (F-17).

Instructions: regenerate, shorten, conversational, cover_criterion. The budget the user set is
kept. Safe to retry: it only writes if the segment is still waiting for this edit.
"""

import logging
import math
import re
from typing import Any
from uuid import UUID

from pydantic import BaseModel

from app import ai, rubric_coverage
from app.config import get_settings
from app.context import JobContext
from app.generate_script import (
    MAX_NOTES_CHARS,
    MAX_SLIDE_CHARS,
    mock_script,
    normalise,
    spoken_seconds,
)
from app.jobs import job
from app.prompts import generate_script as prompt

log = logging.getLogger("worker.edit_segment")

Instruction = str


class EditPayload(BaseModel):
    segment_id: UUID
    instruction: Instruction
    criterion_id: UUID | None = None


# ---------------------------------------------------------------------------
# Mock edits (test mode)
# ---------------------------------------------------------------------------

_CONTRACTIONS = {
    r"\bIt is\b": "It's",
    r"\bit is\b": "it's",
    r"\bWe are\b": "We're",
    r"\bwe are\b": "we're",
    r"\bI am\b": "I'm",
    r"\bdo not\b": "don't",
    r"\bThat is\b": "That's",
    r"\bthat is\b": "that's",
}


def _units(text: str, style: str) -> list[str]:
    if style == "key_points":
        return [ln for ln in text.splitlines() if ln.strip()]
    return [s for s in re.split(r"(?<=[.!?])\s+", text.strip()) if s]


def mock_edit(
    instruction: str, text: str, style: str, slide: dict, criterion: dict | None
) -> dict[str, Any]:
    joiner = "\n" if style == "key_points" else " "
    units = _units(text, style)
    if instruction == "shorten":
        keep = math.ceil(len(units) * 2 / 3)
        new = joiner.join(units[: max(1, keep - (keep == len(units)))])
    elif instruction == "conversational":
        new = text
        for pattern, repl in _CONTRACTIONS.items():
            new = re.sub(pattern, repl, new)
        if style == "key_points":
            new = re.sub(r"^- ", "- So, ", new, count=1)
        elif not new.startswith("So,"):
            new = f"So, {new[:1].lower()}{new[1:]}"
    elif instruction == "cover_criterion" and criterion is not None:
        add = f"How this shows {criterion['name'].lower()}: [add your point]"
        new = f"{text}\n- {add}" if style == "key_points" else f"{text} {add}."
    else:  # regenerate
        # Surround the slide with stand-ins so it isn't written as the opening or closing slide.
        filler = {"index": 0, "title": "", "text": "", "notes": ""}
        trio = [filler, slide, {**filler, "index": slide["index"] + 1}]
        new = mock_script(trio, [], style, "formal").data["slides"][1]["text"]
    words = re.findall(r"[A-Za-z]{4,}", new)
    return {
        "text": new,
        "keywords": list(dict.fromkeys(w.lower() for w in words))[:3],
        "est_seconds": 0,
        "criteria": [],
    }


# ---------------------------------------------------------------------------
# The job
# ---------------------------------------------------------------------------


def _fail(ctx: JobContext, segment_id: UUID, code: str) -> dict[str, Any]:
    assert ctx.conn is not None
    ctx.conn.execute(
        """update public.script_segments set edit_status = 'failed', edit_error = %s
            where id = %s and edit_status = 'pending'""",
        (code, segment_id),
    )
    return {"status": "failed", "error_code": code}


@job("edit_script_segment")
def edit_script_segment(payload: dict[str, Any], ctx: JobContext) -> dict[str, Any]:
    if ctx.conn is None:
        raise RuntimeError("edit_script_segment needs a database connection")
    p = EditPayload.model_validate(payload)
    if p.instruction not in prompt.INSTRUCTIONS:
        raise ValueError(f"unknown instruction {p.instruction!r}")
    settings = ctx.extra.get("settings") or get_settings()

    seg = ctx.conn.execute(
        """select g.id, g.user_id, g.script_id, g.slide_index, g.text, g.budget_seconds,
                  g.criteria_ids, g.est_seconds, g.edit_status, s.deck_id, s.rubric_id,
                  s.style, s.tone, p.title
             from public.script_segments g
             join public.scripts s on s.id = g.script_id
             join public.projects p on p.id = s.project_id
            where g.id = %s""",
        (p.segment_id,),
    ).fetchone()
    if seg is None or seg["edit_status"] != "pending":
        return {"skipped": "not_pending"}

    slides = [
        {
            "index": r["index"],
            "title": r["title"],
            "text": (r["body_text"] or "")[:MAX_SLIDE_CHARS],
            "notes": (r["notes"] or "")[:MAX_NOTES_CHARS],
        }
        for r in ctx.conn.execute(
            """select index, title, body_text, notes from public.slides
                where deck_id = %s order by index""",
            (seg["deck_id"],),
        ).fetchall()
    ]
    criteria = (
        ctx.conn.execute(
            """select id, name, weight, description from public.rubric_criteria
                where rubric_id = %s order by position""",
            (seg["rubric_id"],),
        ).fetchall()
        if seg["rubric_id"]
        else []
    )
    criterion = None
    if p.instruction == "cover_criterion":
        criterion = ctx.conn.execute(
            """select id, name, description, coverage_note from public.rubric_criteria
                where id = %s and user_id = %s""",
            (p.criterion_id, seg["user_id"]),
        ).fetchone()
        if criterion is None:
            return _fail(ctx, p.segment_id, "criterion_missing")
    current = ctx.conn.execute(
        """select slide_index, text from public.script_segments
            where script_id = %s order by slide_index""",
        (seg["script_id"],),
    ).fetchall()
    slide = next((s for s in slides if s["index"] == seg["slide_index"]), None)
    if slide is None:
        return _fail(ctx, p.segment_id, "no_slides")

    try:
        if settings.ai_mode == "mock":
            result = ai.AiResult(
                data=mock_edit(p.instruction, seg["text"], seg["style"], slide, criterion),
                model=ai.MOCK_MODEL,
            )
        else:
            result = ai.structured_call(
                settings=settings,
                schema_name="edit-segment",
                system=prompt.SYSTEM,
                context_text=prompt.deck_text(seg["title"], slides, criteria),
                user_text=prompt.edit_task_text(
                    style=seg["style"],
                    tone=seg["tone"],
                    slide_index=seg["slide_index"],
                    budget_seconds=seg["budget_seconds"],
                    instruction=p.instruction,
                    current_script=current,
                    criterion=criterion,
                ),
                effort="medium",
                client=ctx.extra.get("ai_client"),
            )
    except ai.AiError as exc:
        if exc.retryable and not ctx.is_last_attempt:
            raise
        log.warning("segment %s edit failed: %s %s", p.segment_id, exc.code, exc)
        return _fail(ctx, p.segment_id, "refused" if exc.code == "refused" else "internal")
    except Exception:
        if ctx.is_last_attempt:
            _fail(ctx, p.segment_id, "internal")
        raise

    (new,) = normalise(
        {"slides": [{"number": seg["slide_index"], **result.data}]},
        [seg["slide_index"]],
        seg["style"],
        len(criteria),
    )
    if not new.text:
        return _fail(ctx, p.segment_id, "empty")
    criteria_ids = [criteria[n - 1]["id"] for n in new.criteria_numbers]
    if criterion is not None and criterion["id"] not in criteria_ids:
        criteria_ids.append(criterion["id"])
    est = new.est_seconds
    if result.model == ai.MOCK_MODEL:
        # Test mode has no estimate of its own: scale the old one by length.
        ratio = len(new.text.split()) / max(1, len(seg["text"].split()))
        est = min(900, max(spoken_seconds(new.text), round(seg["est_seconds"] * ratio)))
        criteria_ids = criteria_ids or list(seg["criteria_ids"] or [])

    with ctx.conn.transaction():
        updated = ctx.conn.execute(
            """update public.script_segments
                  set text = %s, keywords = %s, est_seconds = %s,
                      criteria_ids = %s, edit_status = null, edit_instruction = null,
                      edit_error = null
                where id = %s and edit_status = 'pending'
            returning id""",
            (new.text, new.keywords, est, criteria_ids, p.segment_id),
        ).fetchone()
        if updated is None:
            return {"skipped": "not_pending"}
        if result.model != ai.MOCK_MODEL:
            u = result.usage
            ctx.conn.execute(
                """insert into public.usage_events
                     (user_id, action, job_id, provider, model, prompt_version, input_tokens,
                      output_tokens, cache_read_tokens, cache_write_tokens, cost_usd)
                   values (%s, 'script_draft', %s, 'anthropic', %s, %s, %s, %s, %s, %s, %s)""",
                (
                    seg["user_id"],
                    ctx.extra.get("job_id"),
                    result.model,
                    prompt.EDIT_PROMPT_VERSION,
                    u.input_tokens,
                    u.output_tokens,
                    u.cache_read_tokens,
                    u.cache_write_tokens,
                    u.cost_usd(),
                ),
            )
        # The rubric review reads the script too, so check it again with the new wording.
        rubric_coverage.queue_if_ready(ctx.conn, seg["rubric_id"])
    return {"status": "done", "instruction": p.instruction}
