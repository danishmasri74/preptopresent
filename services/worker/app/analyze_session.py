"""analyze_session job: turns a recorded rehearsal into metrics, scores, moments and coaching
notes (spec F-30, §5; architecture §5.3).

Queued by confirm_session_audio() once the audio is in storage. Three stages, each saved as it
finishes so the processing screen fills in early, and each reused on a retry (a retried job
never pays for transcription twice):

  timing   slide timeline + script budgets → total time and slide timing (no external calls)
  speech   audio → ElevenLabs transcript + Praat pitch/loudness → speech metrics
  coaching Claude content check → scores and moments → Claude coaching notes

A transcription failure fails the analysis (nothing to score without words). Claude failures
don't: the report then shows scores without the content score or without coaching notes.
"""

import logging
from typing import Any
from uuid import UUID

from psycopg.types.json import Jsonb
from pydantic import BaseModel

from app import ai
from app.analysis import audio as audio_mod
from app.analysis import prosody as prosody_mod
from app.analysis import scoring
from app.analysis import transcribe as tr
from app.config import get_settings
from app.context import JobContext
from app.jobs import job
from app.prompts import analyze_content as content_prompt
from app.prompts import session_feedback as feedback_prompt

log = logging.getLogger("worker.analyze_session")

RECORDINGS_BUCKET = "recordings"
# Fewer words than this means the microphone didn't pick up the talk.
MIN_WORDS = 5
ACTION = "rehearsal_analysis"


class AnalyzePayload(BaseModel):
    session_id: UUID


class AnalysisFailed(Exception):
    def __init__(self, code: str, message: str = "") -> None:
        super().__init__(message or code)
        self.code = code


# ---------------------------------------------------------------------------
# Small database helpers
# ---------------------------------------------------------------------------


def _set_stage(ctx: JobContext, sid: UUID, stage: str, state: str) -> None:
    ctx.conn.execute(
        """update public.session_analysis
              set stages = jsonb_set(stages, %s, to_jsonb(%s::text))
            where session_id = %s""",
        ([stage], state, sid),
    )


def _fail(ctx: JobContext, sid: UUID, stage: str, code: str) -> dict[str, Any]:
    with ctx.conn.transaction():
        _set_stage(ctx, sid, stage, "failed")
        ctx.conn.execute(
            """update public.session_analysis
                  set status = 'failed', error_code = %s, finished_at = now()
                where session_id = %s""",
            (code, sid),
        )
        ctx.conn.execute("update public.sessions set status = 'failed' where id = %s", (sid,))
    log.warning("analysis of %s failed: %s", sid, code)
    return {"status": "failed", "error_code": code}


def _log_usage(
    ctx: JobContext,
    user_id: Any,
    *,
    provider: str,
    model: str,
    prompt_version: str | None = None,
    usage: ai.Usage | None = None,
    audio_seconds: float | None = None,
    cost_usd: float,
) -> None:
    u = usage or ai.Usage()
    ctx.conn.execute(
        """insert into public.usage_events
             (user_id, action, job_id, provider, model, prompt_version, input_tokens,
              output_tokens, cache_read_tokens, cache_write_tokens, audio_seconds, cost_usd)
           values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)""",
        (
            user_id,
            ACTION,
            ctx.extra.get("job_id"),
            provider,
            model,
            prompt_version,
            u.input_tokens,
            u.output_tokens,
            u.cache_read_tokens,
            u.cache_write_tokens,
            audio_seconds,
            cost_usd,
        ),
    )


def _write_metrics(ctx: JobContext, sid: UUID, user_id: Any, metrics: list[scoring.Metric]) -> None:
    ctx.conn.execute("delete from public.metrics where session_id = %s", (sid,))
    for m in metrics:
        ctx.conn.execute(
            """insert into public.metrics
                 (session_id, user_id, key, value, score, quality, slide_index, detail,
                  scoring_version)
               values (%s, %s, %s, %s, %s, %s, %s, %s, %s)""",
            (
                sid,
                user_id,
                m.key,
                m.value,
                m.score,
                m.quality,
                m.slide_index,
                Jsonb(m.detail),
                scoring.SCORING_VERSION,
            ),
        )


def _write_results(
    ctx: JobContext, sid: UUID, user_id: Any, result: scoring.Result
) -> list[dict[str, Any]]:
    """Replaces metrics, scores and moments; returns the moments with their new ids."""
    _write_metrics(ctx, sid, user_id, result.metrics)
    ctx.conn.execute("delete from public.scores where session_id = %s", (sid,))
    for s in result.scores:
        ctx.conn.execute(
            """insert into public.scores (session_id, user_id, category, value, status,
                                          scoring_version)
               values (%s, %s, %s, %s, %s, %s)""",
            (sid, user_id, s.category, s.value, s.status, result.version),
        )
    ctx.conn.execute("delete from public.moments where session_id = %s", (sid,))
    saved: list[dict[str, Any]] = []
    for m in result.moments:
        row = ctx.conn.execute(
            """insert into public.moments
                 (session_id, user_id, t_ms, end_ms, kind, polarity, slide_index, detail)
               values (%s, %s, %s, %s, %s, %s, %s, %s) returning id""",
            (sid, user_id, m.t_ms, m.end_ms, m.kind, m.polarity, m.slide_index, Jsonb(m.detail)),
        ).fetchone()
        saved.append({"id": row["id"], **m.__dict__})
    return saved


# ---------------------------------------------------------------------------
# The job
# ---------------------------------------------------------------------------


@job("analyze_session")
def analyze_session(payload: dict[str, Any], ctx: JobContext) -> dict[str, Any]:
    if ctx.conn is None or ctx.supabase is None:
        raise RuntimeError("analyze_session needs a database connection and storage client")
    sid = AnalyzePayload.model_validate(payload).session_id
    settings = ctx.extra.get("settings") or get_settings()

    session = ctx.conn.execute(
        """select s.*, m.audio_path, m.audio_status, a.status as analysis_status
             from public.sessions s
             join public.session_media m on m.session_id = s.id
             join public.session_analysis a on a.session_id = s.id
            where s.id = %s""",
        (sid,),
    ).fetchone()
    if session is None:
        return {"skipped": "no_session"}
    if session["analysis_status"] == "ready":
        return {"skipped": "already_ready"}
    if session["audio_status"] != "ready":
        return _fail(ctx, sid, "speech", "audio_missing")
    user_id = session["user_id"]
    ctx.conn.execute(
        """update public.session_analysis
              set status = 'running', started_at = coalesce(started_at, now()),
                  scoring_version = %s
            where session_id = %s""",
        (scoring.SCORING_VERSION, sid),
    )

    try:
        inputs, titles, keyterms = _load_inputs(ctx, session)

        # Stage 1: timing
        _set_stage(ctx, sid, "timing", "running")
        t_metrics, _ = scoring.timing_metrics(inputs)
        with ctx.conn.transaction():
            _write_metrics(ctx, sid, user_id, t_metrics)
            _set_stage(ctx, sid, "timing", "done")

        # Stage 2: speech
        _set_stage(ctx, sid, "speech", "running")
        words, prosody = _speech(ctx, settings, session, keyterms)
        if len(words) < MIN_WORDS:
            return _fail(ctx, sid, "speech", "no_speech")
        inputs.words, inputs.prosody = words, prosody
        partial = scoring.score_session(inputs)  # content not in yet
        with ctx.conn.transaction():
            _write_metrics(ctx, sid, user_id, partial.metrics)
            _set_stage(ctx, sid, "speech", "done")

        # Stage 3: coaching
        _set_stage(ctx, sid, "coaching", "running")
        content, content_model, criteria = _content(ctx, settings, session, inputs, titles)
        inputs.content = content
        inputs.rubric_weights = {i: float(c["weight"]) for i, c in enumerate(criteria, start=1)}
        result = scoring.score_session(inputs)
        with ctx.conn.transaction():
            moments = _write_results(ctx, sid, user_id, result)
            ctx.conn.execute(
                """insert into public.feedback (session_id, user_id, content,
                                                content_prompt_version, model)
                   values (%s, %s, %s, %s, %s)
                   on conflict (session_id) do update
                      set content = excluded.content,
                          content_prompt_version = excluded.content_prompt_version,
                          model = excluded.model""",
                (
                    sid,
                    user_id,
                    Jsonb(content) if content else None,
                    content_prompt.PROMPT_VERSION if content else None,
                    content_model,
                ),
            )

        overview = _feedback(ctx, settings, session, inputs, result, moments, titles, criteria)
        with ctx.conn.transaction():
            if overview is not None:
                ctx.conn.execute(
                    """update public.feedback
                          set overview = %s, overview_prompt_version = %s,
                              model = coalesce(model, %s)
                        where session_id = %s""",
                    (
                        Jsonb(overview["data"]),
                        feedback_prompt.PROMPT_VERSION,
                        overview["model"],
                        sid,
                    ),
                )
            _set_stage(ctx, sid, "coaching", "done" if overview is not None else "failed")
            ctx.conn.execute(
                """update public.session_analysis
                      set status = 'ready', error_code = null, finished_at = now()
                    where session_id = %s""",
                (sid,),
            )
            ctx.conn.execute(
                """update public.sessions set status = 'ready', scoring_version = %s
                    where id = %s""",
                (scoring.SCORING_VERSION, sid),
            )
    except AnalysisFailed as exc:
        return _fail(ctx, sid, "speech", exc.code)
    except (tr.TranscribeError, ai.AiError) as exc:
        if exc.retryable and not ctx.is_last_attempt:
            raise
        return _fail(ctx, sid, "speech", "transcribe_failed")
    except Exception:
        if ctx.is_last_attempt:
            _fail(ctx, sid, "speech", "internal")
        raise

    overall = next((s.value for s in result.scores if s.category == "overall"), None)
    return {"status": "ready", "overall": overall, "moments": len(moments)}


# ---------------------------------------------------------------------------
# Stage helpers
# ---------------------------------------------------------------------------


def _load_inputs(
    ctx: JobContext, session: dict[str, Any]
) -> tuple[scoring.Inputs, dict[int, str], list[str]]:
    sid = session["id"]
    events = [
        {"t_ms": e["t_ms"], "slide": e["slide_index"], "kind": e["kind"]}
        for e in ctx.conn.execute(
            """select t_ms, slide_index, kind from public.slide_events
                where session_id = %s order by t_ms, id""",
            (sid,),
        ).fetchall()
    ]
    slides = ctx.conn.execute(
        "select index, title from public.slides where deck_id = %s order by index",
        (session["deck_id"],),
    ).fetchall()
    lo = session["slide_from"] or 1
    hi = session["slide_to"] or 10_000
    titles = {s["index"]: s["title"] or "" for s in slides if lo <= s["index"] <= hi}

    budgets: dict[int, int] = {}
    keywords: list[str] = []
    if session["script_id"]:
        for seg in ctx.conn.execute(
            """select slide_index, budget_seconds, keywords from public.script_segments
                where script_id = %s order by slide_index""",
            (session["script_id"],),
        ).fetchall():
            if seg["slide_index"] in titles:
                budgets[seg["slide_index"]] = seg["budget_seconds"] or 0
                keywords += list(seg["keywords"] or [])

    inputs = scoring.Inputs(
        duration_s=float(session["duration_s"] or 0),
        time_limit_s=session["time_limit_s"],
        session_type=session["type"],
        audio_only=session["audio_only"],
        events=events,
        budgets=budgets,
    )
    keyterms = tr.clean_keyterms([*titles.values(), *keywords])
    return inputs, titles, keyterms


def _speech(
    ctx: JobContext, settings: Any, session: dict[str, Any], keyterms: list[str]
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Transcript and prosody, reusing whatever an earlier attempt already saved."""
    sid, user_id = session["id"], session["user_id"]
    have_t = ctx.conn.execute(
        "select words from public.transcripts where session_id = %s", (sid,)
    ).fetchone()
    have_p = ctx.conn.execute(
        "select hop_ms, f0, intensity from public.prosody_tracks where session_id = %s", (sid,)
    ).fetchone()
    if have_t and have_p:
        return have_t["words"], dict(have_p)

    data = ctx.supabase.storage.from_(RECORDINGS_BUCKET).download(session["audio_path"])
    try:
        samples = audio_mod.decode(data)
    except audio_mod.AudioError as exc:
        raise AnalysisFailed("audio_unreadable", str(exc)) from exc
    seconds = samples.size / audio_mod.SAMPLE_RATE

    if have_p:
        prosody = dict(have_p)
    else:
        p = prosody_mod.analyse(samples, audio_mod.SAMPLE_RATE)
        prosody = {"hop_ms": p.hop_ms, "f0": p.f0, "intensity": p.intensity}
        ctx.conn.execute(
            """insert into public.prosody_tracks (session_id, user_id, hop_ms, f0, intensity)
               values (%s, %s, %s, %s, %s) on conflict (session_id) do nothing""",
            (sid, user_id, p.hop_ms, Jsonb(p.f0), Jsonb(p.intensity)),
        )

    if have_t:
        return have_t["words"], prosody
    t = tr.transcribe(
        data,
        settings=settings,
        keyterms=keyterms,
        audio_seconds=seconds,
        client=ctx.extra.get("stt_client"),
    )
    with ctx.conn.transaction():
        ctx.conn.execute(
            """insert into public.transcripts (session_id, user_id, text, words, language_code,
                                               provider, model, audio_seconds)
               values (%s, %s, %s, %s, %s, %s, %s, %s) on conflict (session_id) do nothing""",
            (
                sid,
                user_id,
                t.text,
                Jsonb(t.words),
                t.language_code,
                t.provider,
                t.model,
                t.audio_seconds,
            ),
        )
        if t.model != tr.MOCK_MODEL:
            _log_usage(
                ctx,
                user_id,
                provider=tr.PROVIDER,
                model=t.model,
                audio_seconds=t.audio_seconds,
                cost_usd=t.cost_usd(len(keyterms)),
            )
    return t.words, prosody


def _criteria(ctx: JobContext, project_id: Any) -> list[dict[str, Any]]:
    rubric = ctx.conn.execute(
        """select id from public.rubrics
            where project_id = %s and status in ('parsed', 'confirmed')
            order by created_at desc limit 1""",
        (project_id,),
    ).fetchone()
    if rubric is None:
        return []
    return ctx.conn.execute(
        """select name, description, weight from public.rubric_criteria
            where rubric_id = %s order by position""",
        (rubric["id"],),
    ).fetchall()


def _content(
    ctx: JobContext,
    settings: Any,
    session: dict[str, Any],
    inputs: scoring.Inputs,
    titles: dict[int, str],
) -> tuple[dict[str, Any] | None, str | None, list[dict[str, Any]]]:
    """Claude's content check (full runs only). Reused if an earlier attempt saved it."""
    criteria = _criteria(ctx, session["project_id"])
    if session["type"] != "full" or len(inputs.words or []) < scoring.CONFIG["min_words"]:
        return None, None, criteria
    saved = ctx.conn.execute(
        "select content, model from public.feedback where session_id = %s and content is not null",
        (session["id"],),
    ).fetchone()
    if saved:
        return saved["content"], saved["model"], criteria

    spans = scoring.slide_spans(inputs.events, int(inputs.duration_s * 1000))
    text = content_prompt.transcript_lines(inputs.words or [], spans, titles)
    try:
        if settings.ai_mode == "mock":
            result = _mock_content(inputs, criteria)
        else:
            result = ai.structured_call(
                settings=settings,
                schema_name="analyze-content",
                system=content_prompt.SYSTEM,
                user_text=content_prompt.user_text(text, criteria, int(inputs.duration_s)),
                effort="medium",
                client=ctx.extra.get("ai_client"),
            )
    except ai.AiError as exc:
        if exc.retryable and not ctx.is_last_attempt:
            raise
        log.warning("content check for %s failed: %s", session["id"], exc.code)
        return None, None, criteria

    data = _clean_content(result.data, len(criteria), inputs.duration_s)
    if result.model != ai.MOCK_MODEL:
        _log_usage(
            ctx,
            session["user_id"],
            provider="anthropic",
            model=result.model,
            prompt_version=content_prompt.PROMPT_VERSION,
            usage=result.usage,
            cost_usd=result.usage.cost_usd(),
        )
    return data, result.model, criteria


def _clean_content(data: dict[str, Any], n_criteria: int, duration_s: float) -> dict[str, Any]:
    """Keep only well-formed parts; clamp times into the talk."""

    def t(v: Any) -> int:
        return int(v) if isinstance(v, int | float) and 0 <= v <= duration_s else 0

    structure = {}
    for part in scoring.STRUCTURE_PARTS:
        p = (data.get("structure") or {}).get(part) or {}
        structure[part] = {
            "present": bool(p.get("present")),
            "t_s": t(p.get("t_s")),
            "note": " ".join(str(p.get("note", "")).split())[:200],
        }
    criteria = {}
    for c in data.get("criteria") or []:
        n = c.get("number")
        if isinstance(n, int) and 1 <= n <= n_criteria and n not in criteria:
            if c.get("coverage") in {"covered", "partial", "missing", "not_assessable"}:
                criteria[n] = {
                    "number": n,
                    "coverage": c["coverage"],
                    "t_s": t(c.get("t_s")),
                    "note": " ".join(str(c.get("note", "")).split())[:300],
                }
    return {"structure": structure, "criteria": [criteria[k] for k in sorted(criteria)]}


def _clock(ms: int) -> str:
    s = ms // 1000
    return f"{s // 60}:{s % 60:02d}"


def measurements(
    session: dict[str, Any],
    inputs: scoring.Inputs,
    result: scoring.Result,
    moments: list[dict[str, Any]],
    titles: dict[int, str],
    criteria: list[dict[str, Any]],
    checkins: dict[str, int],
) -> dict[str, Any]:
    """The only facts the coaching notes may cite."""
    bands = scoring.CONFIG["metrics"]
    overall_metrics = [m for m in result.metrics if m.slide_index is None]
    per_slide: dict[int, dict[str, Any]] = {}
    for m in result.metrics:
        if m.slide_index is None:
            continue
        row = per_slide.setdefault(
            m.slide_index, {"slide": m.slide_index, "title": titles.get(m.slide_index, "")}
        )
        if m.key == "slide_time_s":
            row["seconds"] = m.value
            row["budget_s"] = m.detail.get("budget_s")
        elif m.key == "slide_pace_wpm":
            row["wpm"] = m.value
            row["fillers"] = m.detail.get("fillers")
    content = inputs.content or {}
    return {
        "talk": {
            "duration": _clock(int(inputs.duration_s * 1000)),
            "time_limit": _clock(inputs.time_limit_s * 1000),
            "type": "full run" if session["type"] == "full" else "slide range drill",
            "audio_only": inputs.audio_only,
        },
        "confidence": checkins,
        "scores": [
            {"category": s.category, "value": s.value, "status": s.status} for s in result.scores
        ],
        "metrics": [
            {
                "key": m.key,
                "value": m.value,
                "score": m.score,
                "quality": m.quality,
                **({"good_band": bands[m.key]["good"]} if m.key in bands else {}),
                **({"detail": m.detail} if m.detail else {}),
            }
            for m in overall_metrics
        ],
        "slides": [per_slide[k] for k in sorted(per_slide)],
        "moments": [
            {
                "id": m["id"],
                "at": _clock(m["t_ms"]),
                "kind": m["kind"],
                "polarity": m["polarity"],
                "slide": m["slide_index"],
                **({"detail": m["detail"]} if m["detail"] else {}),
            }
            for m in moments
        ],
        "content": {
            "structure": content.get("structure"),
            "criteria": [
                {
                    "name": criteria[c["number"] - 1]["name"],
                    "coverage": c["coverage"],
                    "note": c["note"],
                }
                for c in content.get("criteria", [])
                if 1 <= c["number"] <= len(criteria)
            ],
        }
        if content
        else None,
    }


def _feedback(
    ctx: JobContext,
    settings: Any,
    session: dict[str, Any],
    inputs: scoring.Inputs,
    result: scoring.Result,
    moments: list[dict[str, Any]],
    titles: dict[int, str],
    criteria: list[dict[str, Any]],
) -> dict[str, Any] | None:
    checkins = {
        r["phase"]: r["confidence"]
        for r in ctx.conn.execute(
            "select phase, confidence from public.session_checkins where session_id = %s",
            (session["id"],),
        ).fetchall()
    }
    facts = measurements(session, inputs, result, moments, titles, criteria, checkins)
    try:
        if settings.ai_mode == "mock":
            out = _mock_feedback(moments)
        else:
            out = ai.structured_call(
                settings=settings,
                schema_name="session-feedback",
                system=feedback_prompt.SYSTEM,
                user_text=feedback_prompt.user_text(facts),
                effort="medium",
                client=ctx.extra.get("ai_client"),
            )
    except ai.AiError as exc:
        if exc.retryable and not ctx.is_last_attempt:
            raise
        log.warning("feedback for %s failed: %s", session["id"], exc.code)
        return None
    if out.model != ai.MOCK_MODEL:
        _log_usage(
            ctx,
            session["user_id"],
            provider="anthropic",
            model=out.model,
            prompt_version=feedback_prompt.PROMPT_VERSION,
            usage=out.usage,
            cost_usd=out.usage.cost_usd(),
        )
    return {"data": clean_feedback(out.data, moments, set(titles)), "model": out.model}


def clean_feedback(
    data: dict[str, Any], moments: list[dict[str, Any]], slides: set[int]
) -> dict[str, Any]:
    """At most 2 strengths and 2 focus areas; ids and slides must be real (spec §6)."""
    ids = {m["id"] for m in moments}

    def text(v: Any, n: int) -> str:
        return " ".join(str(v or "").split())[:n]

    def ref(v: Any, valid: set[int]) -> int | None:
        return v if isinstance(v, int) and v in valid else None

    return {
        "summary": text(data.get("summary"), 300),
        "strengths": [
            {
                "title": text(s.get("title"), 80),
                "detail": text(s.get("detail"), 300),
                "moment_id": ref(s.get("moment_id"), ids),
            }
            for s in (data.get("strengths") or [])[:2]
            if text(s.get("title"), 80)
        ],
        "focus_areas": [
            {
                "title": text(f.get("title"), 80),
                "detail": text(f.get("detail"), 300),
                "next_action": text(f.get("next_action"), 240),
                "moment_id": ref(f.get("moment_id"), ids),
                "slide": ref(f.get("slide"), slides),
            }
            for f in (data.get("focus_areas") or [])[:2]
            if text(f.get("title"), 80)
        ],
    }


# ---------------------------------------------------------------------------
# Mock answers (AI_MODE=mock): deterministic, clearly labelled as test output
# ---------------------------------------------------------------------------


def _mock_content(inputs: scoring.Inputs, criteria: list[dict[str, Any]]) -> ai.AiResult:
    end = int(inputs.duration_s)
    structure = {
        "opening": {"present": True, "t_s": 0, "note": "Test mode: sample result."},
        "roadmap": {"present": False, "t_s": 0, "note": "Test mode: sample result."},
        "signposting": {"present": True, "t_s": min(30, end), "note": "Test mode: sample."},
        "conclusion": {"present": True, "t_s": max(end - 15, 0), "note": "Test mode: sample."},
    }
    return ai.AiResult(
        data={
            "structure": structure,
            "criteria": [
                {"number": i, "coverage": "partial", "t_s": 0, "note": "Test mode: sample."}
                for i in range(1, len(criteria) + 1)
            ],
        },
        model=ai.MOCK_MODEL,
    )


def _mock_feedback(moments: list[dict[str, Any]]) -> ai.AiResult:
    good = next((m for m in moments if m["polarity"] == "positive"), None)
    work = [m for m in moments if m["polarity"] == "needs_work"][:2]
    return ai.AiResult(
        data={
            "summary": "Test mode: sample coaching notes, not a real reading of your talk.",
            "strengths": [
                {
                    "title": "Sample strength",
                    "detail": "Test mode text.",
                    "moment_id": good["id"] if good else 0,
                }
            ],
            "focus_areas": [
                {
                    "title": f"Sample focus: {m['kind'].replace('_', ' ')}",
                    "detail": "Test mode text.",
                    "next_action": "Test mode text.",
                    "moment_id": m["id"],
                    "slide": m["slide_index"] or 0,
                }
                for m in work
            ],
        },
        model=ai.MOCK_MODEL,
    )
