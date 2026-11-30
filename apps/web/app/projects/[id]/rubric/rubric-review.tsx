"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { recheckCoverage, saveRubric } from "@/app/projects/actions";
import { FormError } from "@/components/form";
import { Button } from "@/components/ui/button";
import {
  type CoverageStatus,
  type CriterionDraft,
  MAX_CRITERIA,
  type ReviewCriterion,
  coverageView,
  draftProblems,
  draftTotal,
  formatWeight,
  parseWeight,
  toDraft,
} from "@/lib/rubrics";
import { useOnline } from "@/lib/use-online";
import { cn } from "@/lib/utils";

type Props = {
  projectId: string;
  rubricId: string;
  source: string;
  criteria: ReviewCriterion[];
  coverageStatus: CoverageStatus;
  hasSlides: boolean;
  confirmed: boolean;
  testMode: boolean;
  /** A finished script exists, so weak criteria can link to the prep workspace (F-17). */
  hasScript: boolean;
  /** The script changed since coverage was last checked: check again when the page opens. */
  recheckOnOpen?: boolean;
};

/** Rubric review (F-15): fix the criteria we read, check slide coverage, confirm. */
export function RubricReview(props: Props) {
  const { projectId, rubricId, criteria, coverageStatus, hasSlides } = props;
  const router = useRouter();
  const online = useOnline();
  const [drafts, setDrafts] = useState<CriterionDraft[]>(() => criteria.map(toDraft));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const checking = coverageStatus === "pending" || coverageStatus === "running";

  // While the slides are being checked, pick up results every 3 s (edits stay in local state).
  useEffect(() => {
    if (!checking) return;
    const tick = setInterval(() => router.refresh(), 3000);
    return () => clearInterval(tick);
  }, [checking, router]);

  const total = draftTotal(drafts);
  const problems = draftProblems(drafts);
  const saved = new Map(criteria.map((c) => [c.id, c]));

  function update(key: string, patch: Partial<CriterionDraft>) {
    setDrafts((ds) => ds.map((d) => (d.key === key ? { ...d, ...patch } : d)));
  }

  async function onConfirm() {
    if (problems.length) return;
    setBusy(true);
    setError(null);
    const result = await saveRubric({
      projectId,
      rubricId,
      criteria: drafts.map((d) => ({
        id: d.id,
        name: d.name.trim(),
        weight: parseWeight(d.weight)!,
        description: d.description,
      })),
    });
    if (!result.ok) {
      setBusy(false);
      setError(result.message);
      return;
    }
    router.push(`/projects/${projectId}`);
  }

  async function onRecheck() {
    setError(null);
    const result = await recheckCoverage({ projectId, rubricId });
    if (!result.ok) setError(result.message);
    else router.refresh();
  }

  // Coverage reads the script too, so typing in the prep workspace can make it stale.
  const autoChecked = useRef(false);
  useEffect(() => {
    if (!props.recheckOnOpen || autoChecked.current || checking || !online) return;
    autoChecked.current = true;
    void onRecheck();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once when the page opens
  }, [props.recheckOnOpen, checking, online]);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h1 className="text-[30px] font-bold">Check your rubric</h1>
        <p className="text-[15px] leading-relaxed text-muted-foreground">
          We read these criteria from {props.source}. Fix anything we got wrong. Your scores and
          script suggestions are based on this list.
        </p>
      </div>

      {props.testMode ? (
        <p className="rounded-xl bg-muted px-4 py-3 text-sm text-muted-foreground">
          Test mode: the criteria and slide checks come from the offline test reader, not from
          Claude.
        </p>
      ) : null}
      {!online ? (
        <p role="status" className="rounded-xl bg-muted px-4 py-3 text-sm">
          You&apos;re offline. You can keep editing, but reconnect to save.
        </p>
      ) : null}

      <CoverageBanner
        status={coverageStatus}
        hasSlides={hasSlides}
        hasScript={props.hasScript}
        onRecheck={onRecheck}
        disabled={!online}
      />

      <ol className="flex flex-col gap-2.5" aria-label="Criteria">
        {drafts.map((d, i) => {
          const original = d.id ? saved.get(d.id) : undefined;
          const reworded =
            !original || original.name !== d.name.trim() || original.description !== d.description;
          const view = original && !reworded ? coverageView(original) : null;
          const weightInvalid = parseWeight(d.weight) === null;
          return (
            <li
              key={d.key}
              className="grid grid-cols-[1fr_112px_44px] items-start gap-x-3 gap-y-2 rounded-2xl border border-border bg-card px-5 py-4"
            >
              <label className="sr-only" htmlFor={`name-${d.key}`}>
                Criterion {i + 1} name
              </label>
              <input
                id={`name-${d.key}`}
                value={d.name}
                maxLength={120}
                onChange={(e) => update(d.key, { name: e.target.value })}
                aria-invalid={!d.name.trim() || undefined}
                className="min-h-11 w-full rounded-[10px] border border-transparent bg-background px-2.5 text-[15px] font-semibold hover:border-input focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none aria-invalid:border-attention"
              />
              <div className="relative">
                <label className="sr-only" htmlFor={`weight-${d.key}`}>
                  Criterion {i + 1} weight, percent
                </label>
                <input
                  id={`weight-${d.key}`}
                  value={d.weight}
                  inputMode="decimal"
                  onChange={(e) => update(d.key, { weight: e.target.value })}
                  aria-invalid={weightInvalid || undefined}
                  className="min-h-11 w-full rounded-[10px] border border-transparent bg-background pr-7 pl-2.5 text-right text-[15px] font-bold tabular-nums hover:border-input focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none aria-invalid:border-attention"
                />
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 font-bold text-muted-foreground"
                >
                  %
                </span>
              </div>
              <button
                type="button"
                onClick={() => setDrafts((ds) => ds.filter((x) => x.key !== d.key))}
                disabled={drafts.length === 1}
                aria-label={`Remove ${d.name.trim() || `criterion ${i + 1}`}`}
                className="flex size-11 items-center justify-center rounded-[10px] text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none disabled:opacity-40"
              >
                <svg
                  width="18"
                  height="18"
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
              {d.description ? (
                <p className="col-span-3 line-clamp-2 px-2.5 text-sm text-muted-foreground">
                  {d.description}
                </p>
              ) : null}
              <CoverageLine
                view={view}
                reworded={reworded}
                checking={checking}
                hasSlides={hasSlides}
                fix={
                  props.hasScript && original && !reworded && view?.tone === "attention"
                    ? original.coverage === "needs_details" && original.coverage_slides.length
                      ? {
                          label: "Fill in details",
                          href: `/projects/${projectId}/prep?slide=${original.coverage_slides[0]}`,
                        }
                      : original.coverage === "missing" || original.coverage_slides.length === 0
                        ? {
                            label: "Suggest content",
                            href: `/projects/${projectId}/prep?fix=${original.id}`,
                          }
                        : {
                            label: "Fix in script",
                            href: `/projects/${projectId}/prep?slide=${original.coverage_slides[0]}&fix=${original.id}`,
                          }
                    : null
                }
              />
            </li>
          );
        })}
      </ol>

      <div className="flex items-center justify-between gap-4">
        <Button
          variant="ghost"
          className="min-h-11 px-1 font-semibold text-primary hover:text-primary"
          disabled={drafts.length >= MAX_CRITERIA}
          onClick={() =>
            setDrafts((ds) => [
              ...ds,
              { key: crypto.randomUUID(), id: null, name: "", weight: "0", description: "" },
            ])
          }
        >
          + Add criterion
        </Button>
        <p
          className={cn(
            "font-semibold tabular-nums",
            total === 100 ? "text-accent-foreground" : "text-attention-foreground",
          )}
          aria-live="polite"
        >
          Total {formatWeight(total)}
        </p>
      </div>

      {problems.length ? (
        <p className="rounded-xl bg-attention-soft px-4 py-3 text-sm text-attention-foreground">
          {problems[0]}
        </p>
      ) : null}
      <FormError message={error} />

      <Button
        size="lg"
        className="self-start"
        onClick={onConfirm}
        disabled={busy || problems.length > 0 || !online}
      >
        {busy ? "Saving…" : props.confirmed ? "Save changes" : "Looks right"}
      </Button>
    </div>
  );
}

function CoverageBanner({
  status,
  hasSlides,
  hasScript,
  onRecheck,
  disabled,
}: {
  status: CoverageStatus;
  hasSlides: boolean;
  hasScript: boolean;
  onRecheck: () => void;
  disabled: boolean;
}) {
  if (!hasSlides) {
    return (
      <p className="rounded-xl bg-muted px-4 py-3 text-sm text-muted-foreground">
        Once your slides are uploaded, we&apos;ll show how well they cover each criterion.
      </p>
    );
  }
  if (status === "pending" || status === "running") {
    return (
      <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        <span
          aria-hidden="true"
          className="size-4 animate-spin rounded-full border-2 border-accent border-t-primary motion-reduce:animate-none"
        />
        Checking your {hasScript ? "slides and script" : "slides"} against each criterion…
      </p>
    );
  }
  if (status === "failed") {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-attention-soft px-4 py-3 text-sm text-attention-foreground">
        <span>
          We couldn&apos;t check your {hasScript ? "slides and script" : "slides"} this time.
        </span>
        <Button variant="outline" onClick={onRecheck} disabled={disabled}>
          Check again
        </Button>
      </div>
    );
  }
  return null;
}

function CoverageLine({
  view,
  reworded,
  checking,
  hasSlides,
  fix,
}: {
  view: ReturnType<typeof coverageView>;
  reworded: boolean;
  checking: boolean;
  hasSlides: boolean;
  fix: { label: string; href: string } | null;
}) {
  if (!hasSlides) return null;
  if (reworded) {
    return (
      <p className="col-span-3 px-2.5 text-[13px] text-muted-foreground">
        We&apos;ll check your slides for this after you save.
      </p>
    );
  }
  if (!view) {
    return checking ? (
      <p className="col-span-3 px-2.5 text-[13px] text-muted-foreground">Checking…</p>
    ) : null;
  }
  return (
    <p className="col-span-3 flex items-start gap-2 px-2.5 text-[13px]">
      <span
        aria-hidden="true"
        className={cn(
          "mt-1.5 size-2 shrink-0 rounded-full",
          view.tone === "good" && "bg-primary",
          view.tone === "attention" && "bg-attention",
          view.tone === "neutral" && "bg-[#8a8f99]",
        )}
      />
      <span
        className={cn(
          view.tone === "attention" && "font-semibold text-attention-foreground",
          view.tone === "neutral" && "text-muted-foreground",
        )}
      >
        {view.text}
      </span>
      {fix ? (
        <Link
          href={fix.href}
          className="-my-3 ml-auto flex min-h-11 shrink-0 items-center font-semibold whitespace-nowrap text-primary"
        >
          {fix.label}
        </Link>
      ) : null}
    </p>
  );
}
