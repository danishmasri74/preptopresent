"use client";

import Link from "next/link";
import { useState } from "react";
import { FormError } from "@/components/form";
import { type RehearsalSlide, formatClock, slideDurations } from "@/lib/rehearsal";
import { UploadMessage } from "@/components/upload-message";
import type { UploadState } from "@/lib/recording/uploader";
import { cn } from "@/lib/utils";
import { recordCheckin } from "./actions";
import type { LiveResult } from "./live";

type Props = {
  projectId: string;
  sessionId: string;
  status: string;
  result: LiveResult;
  slides: RehearsalSlide[];
  preConfidence: number;
  hasScript: boolean;
  /** This run's background upload, once the uploader has picked it up. */
  upload?: UploadState;
  recordError?: string | null;
};

const CONFIDENCE = [1, 2, 3, 4, 5];

/** After the run: post-session confidence and the time spent on each slide. */
export function Finished({
  projectId,
  sessionId,
  status,
  result,
  slides,
  preConfidence,
  hasScript,
  upload,
  recordError,
}: Props) {
  const [confidence, setConfidence] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const tooShort = status === "too_short";
  const durations = slideDurations(result.events, result.durationMs);
  const byIndex = new Map(slides.map((s) => [s.index, s]));
  const visited = [...durations.entries()].filter(([index]) => byIndex.has(index));

  async function choose(n: number) {
    setConfidence(n);
    setError(null);
    const saved = await recordCheckin({ sessionId, confidence: n });
    if (!saved.ok) setError(saved.message);
  }

  return (
    <main className="flex-1 px-10 py-16">
      <div className="mx-auto flex max-w-[600px] flex-col gap-8">
        <div className="flex flex-col gap-2">
          <p className="text-[13px] font-semibold text-muted-foreground">
            {formatClock(result.durationMs)} ·{" "}
            {result.endedBy === "time_limit" ? "stopped at your time limit" : "nice work finishing"}
          </p>
          <h1 className="text-[30px] font-bold">
            {tooShort ? "That was under a minute" : "Rehearsal saved"}
          </h1>
          <p className="text-[15px] leading-relaxed text-muted-foreground">
            {tooShort
              ? "Talks shorter than a minute don't get a score. Rehearse again when you're ready."
              : "Your feedback report arrives in the next update. For now, here's how you used your time."}
          </p>
        </div>

        {!tooShort ? (
          <section
            aria-label="Recording upload"
            className="flex flex-col gap-1.5 rounded-[14px] border border-border bg-card p-4 text-sm"
          >
            {recordError ? (
              <p role="alert" className="font-semibold text-attention-foreground">
                {recordError}
              </p>
            ) : null}
            <div role="status">
              {upload ? (
                <UploadMessage upload={upload} />
              ) : (
                <p className="text-muted-foreground">Preparing your recording for upload…</p>
              )}
            </div>
          </section>
        ) : null}

        {!tooShort ? (
          <section
            className="rounded-[20px] border border-border bg-card p-7"
            aria-labelledby="feel-now"
          >
            <h2 id="feel-now" className="pb-1.5 text-lg font-bold">
              How do you feel now?
            </h2>
            <p className="pb-4 text-sm text-muted-foreground">
              You felt {preConfidence}/5 before you started.
            </p>
            <div
              className="grid grid-cols-5 gap-2"
              role="group"
              aria-label="Confidence now, 1 very nervous to 5 very confident"
            >
              {CONFIDENCE.map((n) => (
                <button
                  key={n}
                  type="button"
                  aria-pressed={confidence === n}
                  onClick={() => void choose(n)}
                  className={cn(
                    "min-h-[52px] rounded-xl border border-border bg-card text-[17px] font-bold hover:border-primary focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none",
                    confidence === n && "border-2 border-primary bg-accent text-accent-foreground",
                  )}
                >
                  {n}
                </button>
              ))}
            </div>
            <div className="flex justify-between pt-2 text-xs text-muted-foreground">
              <span>Very nervous</span>
              <span>Very confident</span>
            </div>
            <div className="pt-3" aria-live="polite">
              {confidence !== null && !error ? (
                <p className="text-sm text-muted-foreground">
                  Thanks. We&apos;ll track how this changes.
                </p>
              ) : null}
              <FormError message={error} />
            </div>
          </section>
        ) : null}

        {visited.length && !tooShort ? (
          <section aria-labelledby="per-slide" className="flex flex-col gap-3">
            <h2 id="per-slide" className="text-lg font-bold">
              Time per slide
            </h2>
            <ul className="flex flex-col divide-y divide-border rounded-[20px] border border-border bg-card px-6">
              {visited.map(([index, ms]) => {
                const s = byIndex.get(index)!;
                const over = s.budgetSeconds > 0 && ms > s.budgetSeconds * 1000 + 5000;
                return (
                  <li key={index} className="flex items-center gap-3 py-3 text-sm">
                    <span className="w-6 text-muted-foreground">{index}</span>
                    <span className="flex-1 truncate">{s.title ?? `Slide ${index}`}</span>
                    <span
                      className={cn(
                        "tabular-nums",
                        over && "font-semibold text-attention-foreground",
                      )}
                    >
                      {formatClock(ms)}
                      {s.budgetSeconds > 0 ? (
                        <span className="font-normal text-muted-foreground">
                          {" "}
                          of {formatClock(s.budgetSeconds * 1000)}
                          {over ? <span className="sr-only"> (over your plan)</span> : null}
                        </span>
                      ) : null}
                    </span>
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}

        <div className="flex flex-wrap items-center gap-5">
          <Link
            href={hasScript ? `/projects/${projectId}/prep` : `/projects/${projectId}`}
            className="inline-flex min-h-[52px] items-center rounded-xl bg-primary px-6 text-[15px] font-semibold text-primary-foreground hover:bg-primary/90"
          >
            {hasScript ? "Back to prep workspace" : "Back to project"}
          </Link>
          <a
            href={`/projects/${projectId}/rehearse`}
            className="inline-flex min-h-11 items-center font-semibold text-primary"
          >
            Rehearse again
          </a>
        </div>
      </div>
    </main>
  );
}
