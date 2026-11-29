"""check_rubric_coverage job: how well the latest slides cover each rubric criterion (F-15).

Queued after a rubric is read (if slides are ready), after slides are read (if a rubric exists)
and when the user rewords criteria. Safe to retry; a criterion edited while the job ran keeps
its cleared coverage because updates match on the wording the job saw.
"""

import logging
import re
from typing import Any
from uuid import UUID

from psycopg.types.json import Jsonb
from pydantic import BaseModel

from app import ai
from app.config import get_settings
from app.context import JobContext
from app.jobs import job
from app.prompts import rubric_coverage as prompt

log = logging.getLogger("worker.rubric_coverage")

COVERAGE = {"covered", "partial", "missing", "not_in_slides"}
MAX_SLIDE_CHARS = 1500

_TALK_ONLY = re.compile(
    r"\b(deliver\w*|voice|eye contact|body language|timing|time management|q\s*&\s*a|"
    r"questions?|answer\w*|confiden\w*|presentation skills?|speak\w*)\b",
    re.IGNORECASE,
)
_STOP = {
    "the",
    "and",
    "for",
    "with",
    "that",
    "this",
    "from",
    "your",
    "are",
    "how",
    "well",
    "clear",
    "clearly",
    "shows",
    "show",
    "uses",
    "using",
    "into",
    "their",
    "about",
    "presents",
    "explains",
}


class CoveragePayload(BaseModel):
    rubric_id: UUID


def queue(conn: Any, user_id: Any, rubric_id: Any) -> None:
    """Mark a rubric as waiting for a coverage check and queue the job."""
    conn.execute(
        "update public.rubrics set coverage_status = 'pending' where id = %s", (rubric_id,)
    )
    conn.execute(
        """insert into public.jobs (user_id, kind, payload)
           values (%s, 'check_rubric_coverage', %s)""",
        (user_id, Jsonb({"rubric_id": str(rubric_id)})),
    )


def _words(text: str) -> set[str]:
    return {w for w in re.findall(r"[a-z]{4,}", text.lower()) if w not in _STOP}


def mock_coverage(slides: list[dict], criteria: list[dict]) -> ai.AiResult:
    """Rough keyword-overlap stand-in for the real check (test mode only)."""
    out = []
    for i, c in enumerate(criteria, start=1):
        if _TALK_ONLY.search(c["name"]):
            out.append({"number": i, "coverage": "not_in_slides", "slides": [], "note": ""})
            continue
        name_words = _words(c["name"])
        hits = [
            s["index"] for s in slides if name_words & _words(f"{s['title'] or ''} {s['text']}")
        ]
        if len(hits) >= 2:
            out.append({"number": i, "coverage": "covered", "slides": hits, "note": ""})
        elif hits:
            note = f"Only slide {hits[0]} touches on this. Check it covers the whole criterion."
            out.append({"number": i, "coverage": "partial", "slides": hits, "note": note})
        else:
            out.append({"number": i, "coverage": "missing", "slides": [], "note": ""})
    return ai.AiResult(data={"criteria": out}, model=ai.MOCK_MODEL)


def _set_status(ctx: JobContext, rubric_id: UUID, status: str | None) -> None:
    assert ctx.conn is not None
    ctx.conn.execute(
        "update public.rubrics set coverage_status = %s where id = %s", (status, rubric_id)
    )


@job("check_rubric_coverage")
def check_rubric_coverage(payload: dict[str, Any], ctx: JobContext) -> dict[str, Any]:
    if ctx.conn is None:
        raise RuntimeError("check_rubric_coverage needs a database connection")
    rubric_id = CoveragePayload.model_validate(payload).rubric_id
    settings = ctx.extra.get("settings") or get_settings()

    rubric = ctx.conn.execute(
        "select id, user_id, project_id, status from public.rubrics where id = %s", (rubric_id,)
    ).fetchone()
    if rubric is None or rubric["status"] not in ("parsed", "confirmed"):
        return {"skipped": "rubric_not_ready"}
    deck = ctx.conn.execute(
        """select id from public.decks where project_id = %s and status = 'ready'
            order by version desc limit 1""",
        (rubric["project_id"],),
    ).fetchone()
    if deck is None:
        _set_status(ctx, rubric_id, None)
        return {"skipped": "no_slides"}

    criteria = ctx.conn.execute(
        """select id, name, description from public.rubric_criteria
            where rubric_id = %s order by position""",
        (rubric_id,),
    ).fetchall()
    slides = [
        {"index": s["index"], "title": s["title"], "text": (s["body_text"] or "")[:MAX_SLIDE_CHARS]}
        for s in ctx.conn.execute(
            "select index, title, body_text from public.slides where deck_id = %s order by index",
            (deck["id"],),
        ).fetchall()
    ]
    if not criteria or not slides:
        _set_status(ctx, rubric_id, None)
        return {"skipped": "nothing_to_check"}

    _set_status(ctx, rubric_id, "running")
    try:
        if settings.ai_mode == "mock":
            result = mock_coverage(slides, criteria)
        else:
            result = ai.structured_call(
                settings=settings,
                schema_name="rubric-coverage",
                system=prompt.SYSTEM,
                user_text=prompt.user_text(slides, criteria),
                effort="medium",
                client=ctx.extra.get("ai_client"),
            )
    except ai.AiError as exc:
        if exc.retryable and not ctx.is_last_attempt:
            raise
        log.warning("coverage for rubric %s failed: %s %s", rubric_id, exc.code, exc)
        _set_status(ctx, rubric_id, "failed")
        return {"status": "failed", "error_code": exc.code}
    except Exception:
        if ctx.is_last_attempt:
            _set_status(ctx, rubric_id, "failed")
        raise

    valid_slides = {s["index"] for s in slides}
    by_number = {
        item.get("number"): item
        for item in result.data.get("criteria", [])
        if item.get("coverage") in COVERAGE
    }
    updated = 0
    with ctx.conn.transaction():
        for i, c in enumerate(criteria, start=1):
            item = by_number.get(i)
            if item is None:
                continue
            nums = sorted({n for n in item.get("slides", []) if n in valid_slides})
            note = " ".join(str(item.get("note", "")).split())[:300] or None
            ctx.conn.execute(
                """update public.rubric_criteria
                      set coverage = %s, coverage_slides = %s, coverage_note = %s
                    where id = %s and name = %s and description = %s""",
                (item["coverage"], nums, note, c["id"], c["name"], c["description"]),
            )
            updated += 1
        ctx.conn.execute(
            """update public.rubrics
                  set coverage_status = 'done', coverage_deck_id = %s, coverage_model = %s,
                      coverage_prompt_version = %s
                where id = %s""",
            (deck["id"], result.model, prompt.PROMPT_VERSION, rubric_id),
        )
        if result.model != ai.MOCK_MODEL:
            u = result.usage
            ctx.conn.execute(
                """insert into public.usage_events
                     (user_id, action, job_id, provider, model, prompt_version, input_tokens,
                      output_tokens, cache_read_tokens, cache_write_tokens, cost_usd)
                   values (%s, 'rubric_read', %s, 'anthropic', %s, %s, %s, %s, %s, %s, %s)""",
                (
                    rubric["user_id"],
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
    return {"status": "done", "criteria": updated}
