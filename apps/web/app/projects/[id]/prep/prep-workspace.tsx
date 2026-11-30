"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { requestSegmentEdit, saveSegment } from "@/app/projects/actions";
import { FormError } from "@/components/form";
import { Button } from "@/components/ui/button";
import type { ReviewCriterion } from "@/lib/rubrics";
import {
  EDIT_ERROR_MESSAGES,
  EDIT_LABELS,
  type EditInstruction,
  type ScriptSegment,
  type ScriptSummary,
  attentionReason,
  budgetOptions,
  formatDuration,
  placeholders,
} from "@/lib/scripts";
import { useOnline } from "@/lib/use-online";
import { cn } from "@/lib/utils";

export type PrepSlide = { index: number; title: string | null; imageUrl: string | null };

type Props = {
  projectId: string;
  title: string;
  timeLimitS: number;
  script: ScriptSummary;
  segments: ScriptSegment[];
  slides: PrepSlide[];
  criteria: ReviewCriterion[];
  initialSlide: number;
  fixCriterionId: string | null;
};

type SaveState = "idle" | "saving" | "saved" | "error";
const SAVE_DELAY_MS = 900;

/** Prep workspace (F-17): edit each slide's script and time budget, ask for AI rewrites. */
export function PrepWorkspace(props: Props) {
  const { projectId, timeLimitS, segments, slides, criteria } = props;
  const router = useRouter();
  const online = useOnline();
  const [selected, setSelected] = useState(
    slides.some((s) => s.index === props.initialSlide)
      ? props.initialSlide
      : (slides[0]?.index ?? 1),
  );
  const [fixId, setFixId] = useState(props.fixCriterionId);
  const [drafts, setDrafts] = useState<Record<string, string>>(() =>
    Object.fromEntries(segments.map((s) => [s.id, s.text])),
  );
  // Budget picks shown straight away, before the server round trip finishes.
  const [budgets, setBudgets] = useState<Record<string, number>>({});
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [error, setError] = useState<string | null>(null);
  const [confirmRegenerate, setConfirmRegenerate] = useState(false);
  const knownServerText = useRef(new Map(segments.map((s) => [s.id, s.text])));
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const bySlide = new Map(segments.map((s) => [s.slide_index, s]));
  const seg = bySlide.get(selected);
  const slide = slides.find((s) => s.index === selected);
  const pendingAny = segments.some((s) => s.edit_status === "pending");
  const busy = seg?.edit_status === "pending";
  const totalEst = segments.reduce((sum, s) => sum + s.est_seconds, 0);
  const totalBudget = segments.reduce((sum, s) => sum + (budgets[s.id] ?? s.budget_seconds), 0);
  const weakCriteria = criteria.filter((c) => c.coverage === "partial" || c.coverage === "missing");
  const fixCriterion = criteria.find((c) => c.id === fixId) ?? null;
  const criteriaNames = new Map(criteria.map((c) => [c.id, c.name]));

  // Pick up AI rewrites from the server without clobbering text the user is typing.
  useEffect(() => {
    const changed = segments.filter((s) => knownServerText.current.get(s.id) !== s.text);
    if (!changed.length) return;
    for (const s of changed) knownServerText.current.set(s.id, s.text);
    setDrafts((current) => ({
      ...current,
      ...Object.fromEntries(changed.map((s) => [s.id, s.text])),
    }));
  }, [segments]);

  useEffect(() => {
    if (!pendingAny) return;
    const tick = setInterval(() => router.refresh(), 2000);
    return () => clearInterval(tick);
  }, [pendingAny, router]);

  const save = useCallback(
    async (segmentId: string, patch: { text?: string; budgetSeconds?: number }) => {
      if (timer.current) clearTimeout(timer.current);
      setSaveState("saving");
      const result = await saveSegment({ projectId, segmentId, ...patch });
      if (!result.ok) {
        setSaveState("error");
        setError(result.message);
        return false;
      }
      if (patch.text !== undefined) knownServerText.current.set(segmentId, patch.text);
      setSaveState("saved");
      setError(null);
      router.refresh();
      return true;
    },
    [projectId, router],
  );

  function selectSlide(index: number) {
    flush();
    setSelected(index);
    setConfirmRegenerate(false);
    const url = new URL(window.location.href);
    url.searchParams.set("slide", String(index));
    window.history.replaceState(null, "", url);
  }

  function onType(text: string) {
    if (!seg) return;
    setDrafts((d) => ({ ...d, [seg.id]: text }));
    setSaveState("idle");
    if (timer.current) clearTimeout(timer.current);
    const id = seg.id;
    timer.current = setTimeout(() => void save(id, { text }), SAVE_DELAY_MS);
  }

  /** Save the current slide's text straight away if it changed. */
  function flush(): Promise<boolean> {
    if (!seg) return Promise.resolve(true);
    const text = drafts[seg.id] ?? seg.text;
    if (text === knownServerText.current.get(seg.id)) return Promise.resolve(true);
    return save(seg.id, { text });
  }

  async function onRewrite(instruction: EditInstruction, criterionId?: string) {
    if (!seg) return;
    if (instruction === "regenerate" && seg.edited_by_user && !confirmRegenerate) {
      setConfirmRegenerate(true);
      return;
    }
    setConfirmRegenerate(false);
    if (!(await flush())) return;
    const result = await requestSegmentEdit({
      projectId,
      segmentId: seg.id,
      instruction,
      criterionId,
    });
    if (!result.ok) return setError(result.message);
    if (instruction === "cover_criterion") setFixId(null);
    router.refresh();
  }

  const text = seg ? (drafts[seg.id] ?? seg.text) : "";
  const toFill = placeholders(text);
  const covers = (seg?.criteria_ids ?? []).map((id) => criteriaNames.get(id)).filter(Boolean);

  return (
    <div className="flex min-h-full flex-1 flex-col">
      <header className="flex items-center gap-4 border-b border-border px-7 py-3">
        <Link
          href={`/projects/${projectId}`}
          aria-label="Back to project"
          className="flex size-11 items-center justify-center rounded-xl text-primary hover:bg-muted"
        >
          <span aria-hidden="true">←</span>
        </Link>
        <h1 className="truncate text-[17px] font-bold">{props.title}</h1>
        <span
          className={cn(
            "text-[13px] tabular-nums",
            totalEst > timeLimitS
              ? "font-semibold text-attention-foreground"
              : "text-muted-foreground",
          )}
        >
          est. {formatDuration(totalEst)} of {formatDuration(timeLimitS)}
        </span>
        <div className="ml-auto flex items-center gap-3">
          <span id="rehearse-note" className="text-xs text-muted-foreground">
            Rehearsal comes next
          </span>
          <Button disabled aria-describedby="rehearse-note">
            Rehearse
          </Button>
        </div>
      </header>

      <div className="flex flex-1">
        <nav aria-label="Slides" className="flex w-[240px] shrink-0 flex-col gap-0.5 px-3 py-5">
          {slides.map((s) => {
            const g = bySlide.get(s.index);
            const reason = g ? attentionReason({ ...g, text: drafts[g.id] ?? g.text }) : null;
            const current = s.index === selected;
            return (
              <button
                key={s.index}
                type="button"
                onClick={() => selectSlide(s.index)}
                aria-current={current ? "true" : undefined}
                className={cn(
                  "flex min-h-11 items-center gap-2.5 rounded-[10px] px-2.5 text-left text-[13.5px] text-[#3a3f48] hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none",
                  current && "bg-card font-semibold text-foreground shadow-xs",
                )}
              >
                <span className="w-5 text-right text-xs text-[#6b7180]">{s.index}</span>{" "}
                <span className="min-w-0 flex-1 truncate">{s.title ?? "Untitled slide"}</span>
                {g?.edit_status === "pending" ? (
                  <span
                    aria-hidden="true"
                    className="size-3 animate-spin rounded-full border-2 border-accent border-t-primary motion-reduce:animate-none"
                  />
                ) : reason ? (
                  <>
                    <span aria-hidden="true" className="size-[7px] rounded-full bg-attention" />
                    <span className="sr-only">, {reason}</span>
                  </>
                ) : null}
              </button>
            );
          })}
          <p className="mt-4 px-2.5 text-xs text-muted-foreground tabular-nums">
            Time budgets: {formatDuration(totalBudget)} of {formatDuration(timeLimitS)}
          </p>
        </nav>

        <main className="min-w-0 flex-1 px-10 pt-8 pb-14">
          <div className="mx-auto flex max-w-[760px] flex-col gap-6">
            {!online ? (
              <p role="status" className="rounded-xl bg-muted px-4 py-3 text-sm">
                You&apos;re offline. Reconnect to keep editing; nothing you typed is lost.
              </p>
            ) : null}
            {weakCriteria.length && !fixCriterion ? (
              <div className="flex items-center justify-between gap-4 rounded-xl bg-[#fdf6ee] px-4 py-3">
                <p className="text-[13.5px]">
                  <strong>
                    {weakCriteria.length} rubric{" "}
                    {weakCriteria.length === 1 ? "criterion is" : "criteria are"}
                  </strong>{" "}
                  weak or missing across your slides.
                </p>
                <Link
                  href={`/projects/${projectId}/rubric`}
                  className="text-[13.5px] font-semibold"
                >
                  Review
                </Link>
              </div>
            ) : null}
            {fixCriterion ? (
              <FixBanner
                criterion={fixCriterion}
                onSlide={fixCriterion.coverage_slides.includes(selected)}
                disabled={busy || !online}
                onRewrite={() => onRewrite("cover_criterion", fixCriterion.id)}
                onDismiss={() => setFixId(null)}
              />
            ) : null}

            {slide && seg ? (
              <>
                <div className="flex items-center gap-5">
                  {slide.imageUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element -- short-lived signed URLs
                    <img
                      src={slide.imageUrl}
                      alt={`Slide ${slide.index}${slide.title ? `: ${slide.title}` : ""}`}
                      className="aspect-video w-[200px] shrink-0 rounded-[10px] border border-border bg-card object-contain"
                    />
                  ) : (
                    <div
                      className="aspect-video w-[200px] shrink-0 rounded-[10px] bg-muted"
                      aria-hidden="true"
                    />
                  )}
                  <div className="flex flex-col gap-1.5">
                    <p className="text-[13px] text-muted-foreground">
                      Slide {slide.index} of {slides.length}
                    </p>
                    <h2 className="text-[26px] font-bold">{slide.title ?? "Untitled slide"}</h2>
                    <label className="flex items-center gap-2 text-[13px] text-muted-foreground">
                      <span>
                        Script runs about {formatDuration(seg.est_seconds)} · time budget{" "}
                        <span className="sr-only">for slide {slide.index}</span>
                      </span>
                      <select
                        value={budgets[seg.id] ?? seg.budget_seconds}
                        disabled={!online}
                        onChange={(e) => {
                          const value = Number(e.target.value);
                          setBudgets((b) => ({ ...b, [seg.id]: value }));
                          void save(seg.id, { budgetSeconds: value });
                        }}
                        className="min-h-9 rounded-lg border border-input bg-card px-2 text-foreground"
                      >
                        {budgetOptions(budgets[seg.id] ?? seg.budget_seconds).map((n) => (
                          <option key={n} value={n}>
                            {formatDuration(n)}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                </div>

                <div className="relative flex flex-col gap-2">
                  <label htmlFor="segment-text" className="sr-only">
                    Script for slide {slide.index}
                  </label>
                  <textarea
                    id="segment-text"
                    value={text}
                    onChange={(e) => onType(e.target.value)}
                    onBlur={() => void flush()}
                    disabled={busy || !online}
                    maxLength={6000}
                    rows={12}
                    className="min-h-64 w-full rounded-2xl border border-border bg-card px-8 py-7 text-[17px] leading-[1.8] focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none disabled:opacity-60"
                  />
                  {busy ? (
                    <p
                      role="status"
                      className="flex items-center gap-2 text-sm text-muted-foreground"
                    >
                      <span
                        aria-hidden="true"
                        className="size-4 animate-spin rounded-full border-2 border-accent border-t-primary motion-reduce:animate-none"
                      />
                      Rewriting this slide…
                    </p>
                  ) : (
                    <p aria-live="polite" className="text-right text-xs text-muted-foreground">
                      {saveState === "saving" ? "Saving…" : saveState === "saved" ? "Saved" : ""}
                    </p>
                  )}
                  {seg.edit_status === "failed" ? (
                    <p
                      role="alert"
                      className="rounded-xl bg-attention-soft px-4 py-3 text-sm text-attention-foreground"
                    >
                      {EDIT_ERROR_MESSAGES[seg.edit_error ?? ""] ?? EDIT_ERROR_MESSAGES.internal}
                    </p>
                  ) : null}
                  <FormError message={error} />
                </div>

                {toFill.length || seg.keywords.length || covers.length ? (
                  <div className="flex flex-col gap-2 text-sm">
                    {toFill.length ? (
                      <p className="text-attention-foreground">Fill in: {toFill.join(", ")}</p>
                    ) : null}
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      {seg.keywords.map((k) => (
                        <span key={k} className="rounded-full bg-muted px-2.5 py-1 font-semibold">
                          {k}
                        </span>
                      ))}
                      {covers.length ? (
                        <span className="text-muted-foreground">Covers: {covers.join(", ")}</span>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {confirmRegenerate ? (
                  <div className="flex flex-wrap items-center gap-3 rounded-xl bg-attention-soft px-4 py-3 text-sm text-attention-foreground">
                    <span>Regenerating replaces your edits on this slide.</span>
                    <Button variant="outline" onClick={() => onRewrite("regenerate")}>
                      Regenerate anyway
                    </Button>
                    <Button variant="ghost" onClick={() => setConfirmRegenerate(false)}>
                      Keep my edits
                    </Button>
                  </div>
                ) : null}

                <div className="flex flex-wrap gap-1">
                  {(Object.keys(EDIT_LABELS) as (keyof typeof EDIT_LABELS)[]).map((key) => (
                    <Button
                      key={key}
                      variant="ghost"
                      className="min-h-11 text-[#3a3f48]"
                      disabled={busy || !online}
                      onClick={() => onRewrite(key)}
                    >
                      {EDIT_LABELS[key]}
                    </Button>
                  ))}
                </div>
              </>
            ) : (
              <p className="text-muted-foreground">This slide has no script yet.</p>
            )}
          </div>
        </main>
      </div>
    </div>
  );
}

function FixBanner({
  criterion,
  onSlide,
  disabled,
  onRewrite,
  onDismiss,
}: {
  criterion: ReviewCriterion;
  onSlide: boolean;
  disabled: boolean;
  onRewrite: () => void;
  onDismiss: () => void;
}) {
  const missing = criterion.coverage === "missing" || criterion.coverage_slides.length === 0;
  return (
    <section
      aria-label={`Improve ${criterion.name}`}
      className="flex flex-col gap-3 rounded-xl border border-attention/30 bg-attention-soft px-4 py-3 text-sm"
    >
      <div className="flex items-start justify-between gap-3">
        <p className="text-attention-foreground">
          <strong>{criterion.name}</strong>
          {missing
            ? " isn't covered by any slide yet. Pick the slide where it fits, then rewrite it to cover the criterion."
            : onSlide
              ? ` is only partly covered here.${criterion.coverage_note ? ` ${criterion.coverage_note}` : ""}`
              : " is partly covered on other slides. You can also add it to this one."}
        </p>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss"
          className="flex size-11 shrink-0 items-center justify-center rounded-[10px] text-attention-foreground hover:bg-attention/10 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 20 20"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M5 5l10 10M15 5L5 15" />
          </svg>
        </button>
      </div>
      <Button variant="outline" className="self-start" disabled={disabled} onClick={onRewrite}>
        Rewrite this slide to cover it
      </Button>
    </section>
  );
}
