"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { ConfidenceCheckin } from "@/components/confidence-checkin";
import { FormError } from "@/components/form";
import {
  type Analysis,
  type Metric,
  type Overview,
  type Score,
  type Step,
  canRetry,
  errorMessage,
  isSettled,
  processingSteps,
  slideTimes,
  speechSnapshot,
} from "@/lib/analysis";
import { formatClock } from "@/lib/rehearsal";
import { useUploads } from "@/lib/recording/use-uploads";
import { useOnline } from "@/lib/use-online";
import { cn } from "@/lib/utils";
import { retryAnalysis } from "./actions";

type Props = {
  projectId: string;
  projectTitle: string;
  sessionId: string;
  userId: string;
  sessionStatus: string;
  durationS: number;
  endedBy: string | null;
  audioReady: boolean;
  analysis: Analysis | null;
  metrics: Metric[];
  scores: Score[];
  overview: Overview | null;
  slideTitles: Record<number, string>;
  preConfidence: number | null;
  postConfidence: number | null;
  partialRecording: boolean;
};

const POLL_MS = 2500;
const SLOW_AFTER_MS = 3 * 60_000;

/** Processing screen (F-30): check-in while waiting, staged progress, early results. */
export function Processing(props: Props) {
  const router = useRouter();
  const online = useOnline();
  const upload = useUploads(props.userId).find((u) => u.sessionId === props.sessionId) ?? null;
  const settled = isSettled(props.analysis) && props.audioReady;
  const [slow, setSlow] = useState(false);

  // Poll while there is still work in flight; pause while offline.
  useEffect(() => {
    if (settled || !online || props.sessionStatus === "too_short") return;
    const tick = setInterval(() => router.refresh(), POLL_MS);
    const slowCheck = setTimeout(() => setSlow(true), SLOW_AFTER_MS);
    return () => {
      clearInterval(tick);
      clearTimeout(slowCheck);
    };
  }, [settled, online, props.sessionStatus, router]);

  // The upload finished in this tab: fetch the confirmed state now rather than on the next tick.
  useEffect(() => {
    if (upload?.phase === "done" && !props.audioReady) router.refresh();
  }, [upload?.phase, props.audioReady, router]);

  if (props.sessionStatus === "too_short") {
    return (
      <Shell {...props} heading="That was under a minute">
        <p className="text-[15px] text-muted-foreground">
          Talks shorter than a minute don&apos;t get a score. Rehearse again when you&apos;re ready.
        </p>
      </Shell>
    );
  }

  const steps = processingSteps(props.analysis, props.audioReady, upload?.phase ?? null);
  const failed = props.analysis?.status === "failed";
  const ready = props.analysis?.status === "ready";
  const timing = props.analysis?.stages.timing === "done" ? slideTimes(props.metrics) : [];
  const speech = props.analysis?.stages.speech === "done" ? speechSnapshot(props.metrics) : [];
  const overall = props.scores.find((s) => s.category === "overall");

  return (
    <Shell
      {...props}
      heading={
        failed
          ? "We couldn't finish your feedback"
          : ready
            ? "Your feedback is ready"
            : "Putting your feedback together"
      }
    >
      {props.partialRecording ? (
        <p role="alert" className="rounded-xl bg-attention-soft px-4 py-3 text-sm">
          Part of your recording wasn&apos;t saved, so some results may be missing.
        </p>
      ) : null}

      {!online && !settled ? (
        <p role="status" className="rounded-xl bg-accent px-4 py-3 text-sm text-accent-foreground">
          You&apos;re offline. Your recording is safe, and this page updates when you&apos;re back
          online.
        </p>
      ) : null}

      {ready && overall?.value != null ? (
        <section
          aria-labelledby="result"
          className="rounded-[20px] border border-border bg-card p-7"
        >
          <div className="flex flex-wrap items-center gap-6">
            <ScoreRing value={overall.value} />
            <div className="flex min-w-[220px] flex-1 flex-col gap-2">
              <h2 id="result" className="text-lg font-bold">
                Overall score
              </h2>
              {props.overview?.summary ? (
                <p className="text-[15px] leading-relaxed">{props.overview.summary}</p>
              ) : null}
            </div>
          </div>
          {props.overview ? <Notes overview={props.overview} /> : null}
          <p className="pt-5 text-sm text-muted-foreground">
            The full report, with moments to replay, the transcript and every score, arrives in the
            next update.
          </p>
        </section>
      ) : null}

      <ConfidenceCheckin
        sessionId={props.sessionId}
        preConfidence={props.preConfidence}
        initial={props.postConfidence}
      />

      <div role="status" aria-live="polite">
        <ol aria-label="Progress" className="flex flex-col">
          {steps.map((step) => (
            <StepRow key={step.key} step={step} />
          ))}
        </ol>
      </div>

      {failed ? (
        <Failure sessionId={props.sessionId} code={props.analysis?.error_code ?? null} />
      ) : null}

      {slow && !settled ? (
        <p className="text-sm text-muted-foreground">
          This is taking longer than usual. You can leave this page; your feedback keeps going and
          will be here when you come back.
        </p>
      ) : null}

      {speech.length ? (
        <section aria-labelledby="speech" className="flex flex-col gap-3">
          <h2 id="speech" className="text-lg font-bold">
            Your speech
          </h2>
          <dl className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {speech.map((s) => (
              <div key={s.label} className="rounded-[16px] border border-border bg-card p-4">
                <dt className="text-sm text-muted-foreground">{s.label}</dt>
                <dd className="pt-1 text-xl font-bold tabular-nums">{s.value}</dd>
                <dd className="pt-1 text-xs text-muted-foreground">{s.note}</dd>
              </div>
            ))}
          </dl>
        </section>
      ) : null}

      {timing.length ? (
        <section aria-labelledby="per-slide" className="flex flex-col gap-3">
          <h2 id="per-slide" className="text-lg font-bold">
            Time per slide
          </h2>
          <ul className="flex flex-col divide-y divide-border rounded-[20px] border border-border bg-card px-6">
            {timing.map((t) => (
              <li key={t.slide} className="flex items-center gap-3 py-3 text-sm">
                <span className="w-6 text-muted-foreground">{t.slide}</span>
                <span className="flex-1 truncate">
                  {props.slideTitles[t.slide] || `Slide ${t.slide}`}
                </span>
                <span
                  className={cn(
                    "tabular-nums",
                    t.over && "font-semibold text-attention-foreground",
                  )}
                >
                  {formatClock(t.seconds * 1000)}
                  {t.budget ? (
                    <span className="font-normal text-muted-foreground">
                      {" "}
                      of {formatClock(t.budget * 1000)}
                      {t.over ? <span className="sr-only"> (over your plan)</span> : null}
                    </span>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </Shell>
  );
}

function Shell({
  projectId,
  projectTitle,
  durationS,
  endedBy,
  heading,
  children,
}: Props & { heading: string; children: React.ReactNode }) {
  return (
    <main className="flex-1 px-10 py-16">
      <div className="mx-auto flex max-w-[600px] flex-col gap-8">
        <div className="flex flex-col gap-2">
          <p className="text-[13px] font-semibold text-muted-foreground">
            {projectTitle} · {formatClock(durationS * 1000)} ·{" "}
            {endedBy === "time_limit" ? "stopped at your time limit" : "nice work finishing"}
          </p>
          <h1 className="text-[30px] font-bold">{heading}</h1>
        </div>
        {children}
        <div className="flex flex-wrap items-center gap-5">
          <Link
            href={`/projects/${projectId}`}
            className="inline-flex min-h-[52px] items-center rounded-xl bg-primary px-6 text-[15px] font-semibold text-primary-foreground hover:bg-primary/90"
          >
            Back to project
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

function StepRow({ step }: { step: Step }) {
  const label = {
    done: "Ready",
    running: "In progress",
    failed: "Didn't finish",
    pending: "Waiting",
  }[step.state];
  return (
    <li className="flex items-center gap-3.5 py-3.5 text-[15px]">
      {step.state === "done" ? (
        <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-primary">
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path
              d="M2.5 6.5l2.2 2 4.8-5"
              stroke="#fff"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      ) : step.state === "running" ? (
        <span
          aria-hidden="true"
          className="size-6 shrink-0 animate-spin rounded-full border-[3px] border-accent border-t-primary motion-reduce:animate-none"
        />
      ) : step.state === "failed" ? (
        <span
          aria-hidden="true"
          className="flex size-6 shrink-0 items-center justify-center rounded-full bg-attention text-sm font-bold text-white"
        >
          !
        </span>
      ) : (
        <span aria-hidden="true" className="size-6 shrink-0 rounded-full border-2 border-border" />
      )}
      <span
        className={cn(
          "flex-1",
          step.state === "running" && "font-semibold",
          step.state === "pending" && "text-muted-foreground",
        )}
      >
        {step.label}
        {step.note ? (
          <span className="block text-[13px] font-normal text-muted-foreground">{step.note}</span>
        ) : null}
      </span>
      <span className="text-[13px] text-muted-foreground">{label}</span>
    </li>
  );
}

function Failure({ sessionId, code }: { sessionId: string; code: string | null }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-3">
      <p role="alert" className="text-[15px]">
        {errorMessage(code)}
      </p>
      {canRetry(code) ? (
        <div>
          <button
            type="button"
            disabled={pending}
            onClick={() =>
              start(async () => {
                const r = await retryAnalysis(sessionId);
                if (!r.ok) setError(r.message);
                else router.refresh();
              })
            }
            className="inline-flex min-h-11 items-center rounded-xl border border-border bg-card px-5 font-semibold hover:border-primary disabled:opacity-60"
          >
            {pending ? "Starting…" : "Try again"}
          </button>
        </div>
      ) : null}
      <FormError message={error} />
    </div>
  );
}

function Notes({ overview }: { overview: Overview }) {
  if (!overview.strengths.length && !overview.focus_areas.length) return null;
  return (
    <div className="grid grid-cols-1 gap-6 pt-6 sm:grid-cols-2">
      {overview.strengths.length ? (
        <div>
          <h3 className="pb-2 text-[15px] font-bold">What went well</h3>
          <ul className="flex flex-col gap-3">
            {overview.strengths.map((s) => (
              <li key={s.title} className="text-sm">
                <strong className="block">{s.title}</strong>
                <span className="text-muted-foreground">{s.detail}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {overview.focus_areas.length ? (
        <div>
          <h3 className="pb-2 text-[15px] font-bold">Work on next</h3>
          <ul className="flex flex-col gap-3">
            {overview.focus_areas.map((f) => (
              <li key={f.title} className="text-sm">
                <strong className="block">{f.title}</strong>
                <span className="text-muted-foreground">{f.detail}</span>
                <span className="block pt-1">{f.next_action}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

function ScoreRing({ value }: { value: number }) {
  const rounded = Math.round(value);
  const circumference = 2 * Math.PI * 50;
  return (
    <svg
      viewBox="0 0 120 120"
      width="112"
      height="112"
      role="img"
      aria-label={`Overall score ${rounded} out of 100`}
    >
      <circle cx="60" cy="60" r="50" fill="none" stroke="#EEEFF2" strokeWidth="10" />
      <circle
        cx="60"
        cy="60"
        r="50"
        fill="none"
        stroke="#3846C4"
        strokeWidth="10"
        strokeLinecap="round"
        strokeDasharray={`${(rounded / 100) * circumference} ${circumference}`}
        transform="rotate(-90 60 60)"
      />
      <text
        x="60"
        y="69"
        textAnchor="middle"
        className="font-heading"
        fontWeight="800"
        fontSize="32"
        fill="#15171C"
      >
        {rounded}
      </text>
    </svg>
  );
}
