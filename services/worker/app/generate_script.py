"""generate_script job: draft a script segment for every slide (F-16, architecture §6).

Safe to retry: segments from an earlier attempt are replaced in one transaction.
"""

import logging
import math
import re
from dataclasses import dataclass
from typing import Any
from uuid import UUID

from pydantic import BaseModel

from app import ai, rubric_coverage
from app.config import get_settings
from app.context import JobContext
from app.jobs import job
from app.prompts import generate_script as prompt

log = logging.getLogger("worker.generate_script")

MAX_SLIDE_CHARS = 2000
MAX_NOTES_CHARS = 2000
MAX_SEGMENT_CHARS = 6000
MAX_SECONDS = 300  # per slide


class GenerateScriptPayload(BaseModel):
    script_id: UUID


@dataclass(frozen=True)
class Segment:
    slide_index: int
    text: str
    keywords: list[str]
    est_seconds: int
    criteria_numbers: list[int]


def spoken_seconds(text: str) -> int:
    """Time to say `text` at the planning pace, rounded up."""
    words = len(re.findall(r"[\w'’-]+", text))
    return math.ceil(words / prompt.WORDS_PER_MINUTE * 60) if words else 0


def normalise(
    data: dict[str, Any], slide_indexes: list[int], style: str, criteria_count: int
) -> list[Segment]:
    """Clean the model's answer: one segment per known slide, sane times and references."""
    by_number = {item.get("number"): item for item in data.get("slides", [])}
    segments = []
    for index in slide_indexes:
        item = by_number.get(index, {})
        text = str(item.get("text", "")).strip()[:MAX_SEGMENT_CHARS]
        keywords = [
            " ".join(str(k).split())[:40] for k in item.get("keywords", []) if str(k).strip()
        ][:4]
        # A full script's length is measurable, so use the word count; key points are expanded
        # aloud, so take the model's estimate (never less than reading the points themselves).
        floor = spoken_seconds(text)
        est = floor if style == "full" else max(floor, int(item.get("est_seconds") or 0))
        criteria = sorted(
            {n for n in item.get("criteria", []) if isinstance(n, int) and 1 <= n <= criteria_count}
        )
        segments.append(Segment(index, text, keywords, min(MAX_SECONDS, max(0, est)), criteria))
    return segments


def budgets(est: list[int], time_limit_s: int) -> list[int]:
    """Default time budgets: proportional to the estimates, scaled to fill the time limit."""
    total = sum(est)
    if total == 0:
        even = time_limit_s // max(1, len(est))
        return [even] * len(est)
    return [max(5, round(e / total * time_limit_s / 5) * 5) for e in est]


# ---------------------------------------------------------------------------
# Mock answers (test mode)
# ---------------------------------------------------------------------------

_STOP = {"the", "and", "for", "with", "that", "this", "from", "your", "are", "our", "into"}


def mock_script(slides: list[dict], criteria: list[dict], style: str, tone: str) -> ai.AiResult:
    """Rule-based stand-in that turns slide text into a plain draft (test mode only)."""
    out = []
    last = len(slides)
    for n, s in enumerate(slides, start=1):
        body = s["text"]
        title = s["title"] or f"slide {s['index']}"
        if title and body.lower().startswith(title.lower()):
            body = body[len(title) :]
        # Slide text arrives as one line; bullets usually start with a capital letter.
        body = re.sub(r"\s*\S+\s+[·�|]\s+[^·�|]*\d+\s*$", "", body)  # footer
        pieces = re.split(r"(?<=[.!?])\s+|(?<=[a-z0-9,)])\s+(?=[A-Z][a-z])", body)
        points: list[str] = []
        for piece in (p.strip(" .•-") for p in pieces):
            if not piece:
                continue
            if points and len(piece.split()) < 3:  # Title Case words, not a new bullet
                points[-1] = f"{points[-1]} {piece}"
            else:
                points.append(piece)
        points = points[:4]
        if not points:
            points = [f"Talk through {title.lower()}"]
        opener = "Hi everyone, " if n == 1 else ""
        if style == "key_points":
            lines = [f"- {opener}{points[0]}"] + [f"- {p}" for p in points[1:]]
            if n == last:
                lines.append("- Thank you, and I'm happy to take questions")
            text = "\n".join(lines)
        else:
            joiner = " So, " if tone == "conversational" else " "
            text = (
                f"{opener}This slide covers {title.lower()}."
                + joiner
                + " ".join(p.rstrip(".") + "." for p in points)
            )
            if n == last:
                text += " Thank you for listening."
        words = [
            w for w in re.findall(r"[A-Za-z]{4,}", f"{title} {body}") if w.lower() not in _STOP
        ]
        keywords = list(dict.fromkeys(w.lower() for w in words))[:3] or [title.lower()]
        slide_words = {w.lower() for w in words}
        touched = [
            i
            for i, c in enumerate(criteria, start=1)
            if {w.lower() for w in re.findall(r"[A-Za-z]{4,}", c["name"])} & slide_words
        ]
        est = spoken_seconds(text) * (2 if style == "key_points" else 1)
        out.append(
            {
                "number": s["index"],
                "text": text,
                "keywords": keywords,
                "est_seconds": est,
                "criteria": touched,
            }
        )
    return ai.AiResult(data={"slides": out}, model=ai.MOCK_MODEL)


# ---------------------------------------------------------------------------
# The job
# ---------------------------------------------------------------------------


def _fail(ctx: JobContext, script_id: UUID, code: str) -> dict[str, Any]:
    assert ctx.conn is not None
    ctx.conn.execute(
        "update public.scripts set status = 'failed', error_code = %s where id = %s",
        (code, script_id),
    )
    return {"status": "failed", "error_code": code}


@job("generate_script")
def generate_script(payload: dict[str, Any], ctx: JobContext) -> dict[str, Any]:
    if ctx.conn is None:
        raise RuntimeError("generate_script needs a database connection")
    script_id = GenerateScriptPayload.model_validate(payload).script_id
    settings = ctx.extra.get("settings") or get_settings()

    script = ctx.conn.execute(
        """select s.id, s.user_id, s.deck_id, s.rubric_id, s.style, s.tone, s.status,
                  p.title, p.time_limit_s, p.audience, p.qa_enabled
             from public.scripts s join public.projects p on p.id = s.project_id
            where s.id = %s""",
        (script_id,),
    )
    script = script.fetchone()
    if script is None:
        return {"skipped": "script_not_found"}
    if script["status"] == "ready":
        return {"skipped": "already_ready"}

    slide_rows = ctx.conn.execute(
        """select id, index, title, body_text, notes from public.slides
            where deck_id = %s order by index""",
        (script["deck_id"],),
    ).fetchall()
    if not slide_rows:
        return _fail(ctx, script_id, "no_slides")
    slides = [
        {
            "index": r["index"],
            "title": r["title"],
            "text": (r["body_text"] or "")[:MAX_SLIDE_CHARS],
            "notes": (r["notes"] or "")[:MAX_NOTES_CHARS],
        }
        for r in slide_rows
    ]
    criteria = (
        ctx.conn.execute(
            """select id, name, weight, description, coverage, coverage_slides, coverage_note
                 from public.rubric_criteria
                where rubric_id = %s order by position""",
            (script["rubric_id"],),
        ).fetchall()
        if script["rubric_id"]
        else []
    )

    try:
        if settings.ai_mode == "mock":
            result = mock_script(slides, criteria, script["style"], script["tone"])
        else:
            result = ai.structured_call(
                settings=settings,
                schema_name="generate-script",
                system=prompt.SYSTEM,
                context_text=prompt.deck_text(script["title"], slides, criteria),
                user_text=prompt.task_text(
                    style=script["style"],
                    tone=script["tone"],
                    audience=script["audience"],
                    time_limit_s=script["time_limit_s"],
                    slide_count=len(slides),
                    qa_after=script["qa_enabled"],
                    coverage=criteria,
                ),
                effort="high",
                max_tokens=64000,
                stream=True,
                client=ctx.extra.get("ai_client"),
            )
    except ai.AiError as exc:
        if exc.retryable and not ctx.is_last_attempt:
            raise
        log.warning("script %s: AI error %s: %s", script_id, exc.code, exc)
        return _fail(ctx, script_id, "refused" if exc.code == "refused" else "internal")
    except Exception:
        if ctx.is_last_attempt:
            _fail(ctx, script_id, "internal")
        raise

    segments = normalise(result.data, [s["index"] for s in slides], script["style"], len(criteria))
    if not any(seg.text for seg in segments):
        return _fail(ctx, script_id, "empty")
    plan = budgets([seg.est_seconds for seg in segments], script["time_limit_s"])
    slide_ids = {r["index"]: r["id"] for r in slide_rows}
    criterion_ids = [c["id"] for c in criteria]

    with ctx.conn.transaction():
        ctx.conn.execute("delete from public.script_segments where script_id = %s", (script_id,))
        with ctx.conn.cursor() as cur:
            cur.executemany(
                """insert into public.script_segments
                     (user_id, script_id, slide_id, slide_index, text, keywords, est_seconds,
                      budget_seconds, criteria_ids)
                   values (%s, %s, %s, %s, %s, %s, %s, %s, %s)""",
                [
                    (
                        script["user_id"],
                        script_id,
                        slide_ids.get(seg.slide_index),
                        seg.slide_index,
                        seg.text,
                        seg.keywords,
                        seg.est_seconds,
                        min(900, budget),
                        [criterion_ids[n - 1] for n in seg.criteria_numbers],
                    )
                    for seg, budget in zip(segments, plan, strict=True)
                ],
            )
        ctx.conn.execute(
            """update public.scripts
                  set status = 'ready', error_code = null, model = %s, prompt_version = %s
                where id = %s""",
            (result.model, prompt.PROMPT_VERSION, script_id),
        )
        if result.model != ai.MOCK_MODEL:
            u = result.usage
            ctx.conn.execute(
                """insert into public.usage_events
                     (user_id, action, job_id, provider, model, prompt_version, input_tokens,
                      output_tokens, cache_read_tokens, cache_write_tokens, cost_usd)
                   values (%s, 'script_draft', %s, 'anthropic', %s, %s, %s, %s, %s, %s, %s)""",
                (
                    script["user_id"],
                    ctx.extra.get("job_id"),
                    result.model,
                    prompt.PROMPT_VERSION,
                    u.input_tokens,
                    u.output_tokens,
                    u.cache_read_tokens,
                    u.cache_write_tokens,
                    u.cost_usd(),
                ),
            )
        # The rubric review now judges slides and script together: check it again.
        rubric_coverage.queue_if_ready(ctx.conn, script["rubric_id"])
    return {"status": "ready", "segments": len(segments)}
