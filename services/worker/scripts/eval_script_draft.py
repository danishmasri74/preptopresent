"""Evaluate script drafting end to end on local files, without the database or the web app.

Runs the same prompts the worker uses: read the rubric -> check slide coverage -> draft the
script -> check coverage again with the script, as the app does once a script exists. A good
draft turns partial and missing criteria into covered ones, or into needs_details where only
the student can supply the facts.

Usage (from services/worker; AI_MODE must be live, costs about US$0.15-0.30 per run):
  uv run python scripts/eval_script_draft.py \
      --deck ../../samples/decks/fyp-defence-12-slides.pdf \
      --rubric ../../samples/rubrics/fyp-presentation-rubric.pdf \
      --minutes 12 --style full --tone formal --audience examiners --qa \
      --out eval-report.md
"""

import argparse
import mimetypes
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app.jobs  # noqa: E402,F401  (registers all jobs first, avoiding a circular import)
from app import ai  # noqa: E402
from app.config import get_settings  # noqa: E402
from app.generate_script import budgets, normalise  # noqa: E402
from app.parse_rubric import normalise as normalise_rubric  # noqa: E402
from app.prompts import generate_script as draft_prompt  # noqa: E402
from app.prompts import parse_rubric as rubric_prompt  # noqa: E402
from app.prompts import rubric_coverage as coverage_prompt  # noqa: E402
from app.rubric_source import from_file  # noqa: E402
from app.slides import extract_pdf  # noqa: E402

PLACEHOLDER = re.compile(r"\[[^\]]+\]")


def coverage(settings, slides, criteria, costs, scripts=None):  # noqa: ANN001, ANN201
    result = ai.structured_call(
        settings=settings,
        schema_name="rubric-coverage",
        system=coverage_prompt.SYSTEM,
        user_text=coverage_prompt.user_text(slides, criteria, scripts),
        effort="medium",
    )
    costs.append(("coverage", result.usage.cost_usd()))
    by_number = {c["number"]: c for c in result.data.get("criteria", [])}
    return [by_number.get(i, {}) for i in range(1, len(criteria) + 1)]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--deck", required=True)
    ap.add_argument("--rubric", required=True)
    ap.add_argument("--minutes", type=int, default=10)
    ap.add_argument("--style", choices=["full", "key_points"], default="full")
    ap.add_argument("--tone", choices=["formal", "conversational"], default="formal")
    ap.add_argument("--audience", default=None)
    ap.add_argument("--qa", action="store_true")
    ap.add_argument("--out", default="eval-report.md")
    args = ap.parse_args()

    settings = get_settings()
    if settings.ai_mode != "live":
        sys.exit("Set AI_MODE=live in services/worker/.env to run this eval.")
    costs: list[tuple[str, float]] = []

    extracted = extract_pdf(Path(args.deck).read_bytes())
    slides = [
        {"index": s.index, "title": s.title, "text": s.body_text[:2000], "notes": ""}
        for s in extracted
    ]

    rubric_path = Path(args.rubric)
    mime = mimetypes.guess_type(rubric_path.name)[0] or "application/pdf"
    source = from_file(rubric_path.read_bytes(), mime)
    read = ai.structured_call(
        settings=settings,
        schema_name="parse-rubric",
        system=rubric_prompt.SYSTEM,
        user_text=rubric_prompt.user_text(source.text, bool(source.images)),
        images=source.images or None,
        effort="medium",
    )
    costs.append(("rubric", read.usage.cost_usd()))
    parsed, _ = normalise_rubric(read.data)
    criteria = [{"name": c.name, "weight": c.weight, "description": c.description} for c in parsed]

    before = coverage(settings, slides, criteria, costs)
    reviewed = [
        {
            **c,
            "coverage": b.get("coverage"),
            "coverage_slides": b.get("slides", []),
            "coverage_note": b.get("note"),
        }
        for c, b in zip(criteria, before, strict=True)
    ]

    title = Path(args.deck).stem
    drafted = ai.structured_call(
        settings=settings,
        schema_name="generate-script",
        system=draft_prompt.SYSTEM,
        context_text=draft_prompt.deck_text(title, slides, criteria),
        user_text=draft_prompt.task_text(
            style=args.style,
            tone=args.tone,
            audience=args.audience,
            time_limit_s=args.minutes * 60,
            slide_count=len(slides),
            qa_after=args.qa,
            coverage=reviewed,
        ),
        effort="high",
        max_tokens=64000,
        stream=True,
    )
    costs.append(("draft", drafted.usage.cost_usd()))
    segments = normalise(drafted.data, [s["index"] for s in slides], args.style, len(criteria))
    plan = budgets([s.est_seconds for s in segments], args.minutes * 60)

    scripts = {s["index"]: seg.text for s, seg in zip(slides, segments, strict=True)}
    after = coverage(settings, slides, criteria, costs, scripts)

    out = [f"# Script draft eval: {title}", ""]
    out.append(
        f"Prompt `{draft_prompt.PROMPT_VERSION}` · {args.style} · {args.tone} · "
        f"{args.minutes} min · model {drafted.model}"
    )
    total = sum(s.est_seconds for s in segments)
    out.append(f"Estimated length {total // 60}:{total % 60:02d} of {args.minutes}:00")
    out.append(
        f"Cost: {', '.join(f'{k} ${v:.3f}' for k, v in costs)}; "
        f"total ${sum(v for _, v in costs):.3f}"
    )
    out += ["", "## Rubric coverage: slides only → slides + script", ""]
    out.append("| Criterion | Weight | Slides only | With script | Remaining note |")
    out.append("| --- | --- | --- | --- | --- |")
    for c, b, a in zip(criteria, before, after, strict=True):
        out.append(
            f"| {c['name']} | {c['weight']:g}% | {b.get('coverage')} | {a.get('coverage')} | "
            f"{a.get('note') or ''} |"
        )
    out += ["", "## Script", ""]
    names = [c["name"] for c in criteria]
    for s, seg, budget in zip(slides, segments, plan, strict=True):
        tags = ", ".join(names[n - 1] for n in seg.criteria_numbers) or "none"
        out.append(f"### {s['index']}. {s['title']} ({seg.est_seconds}s, budget {budget}s)")
        out.append(f"Covers: {tags} · keywords: {', '.join(seg.keywords)}")
        out.append("")
        out.append(seg.text)
        holes = PLACEHOLDER.findall(seg.text)
        if holes:
            out.append("")
            out.append("Placeholders: " + "; ".join(holes))
        out.append("")
    Path(args.out).write_text("\n".join(out), encoding="utf-8")
    print(f"Wrote {args.out}; total ${sum(v for _, v in costs):.3f}")


if __name__ == "__main__":
    main()
