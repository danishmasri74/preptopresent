"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { draftScript } from "@/app/projects/actions";
import { FormError } from "@/components/form";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  SCRIPT_ERROR_MESSAGES,
  STYLE_LABELS,
  type ScriptSegment,
  type ScriptStyle,
  type ScriptSummary,
  formatDuration,
  placeholders,
  segmentBlocks,
} from "@/lib/scripts";
import { useOnline } from "@/lib/use-online";
import { cn } from "@/lib/utils";

export type ScriptSlide = {
  index: number;
  title: string | null;
  imageUrl: string | null;
};

type DraftProps = {
  projectId: string;
  script: ScriptSummary | null;
  settings: { style: ScriptStyle; tone: string; timeLimitS: number };
  rubric: "none" | "unreviewed" | "confirmed";
};

/** Asks for a draft, shows progress while it's written (F-13), and handles failures (F-16). */
export function ScriptDraft({ projectId, script, settings, rubric }: DraftProps) {
  const router = useRouter();
  const online = useOnline();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onDraft() {
    setBusy(true);
    setError(null);
    const result = await draftScript({ projectId });
    setBusy(false);
    if (!result.ok) return setError(result.message);
    router.refresh();
  }

  if (script?.status === "generating") return <DraftingScript startedAt={script.created_at} />;

  const failed = script?.status === "failed";
  return (
    <section
      aria-labelledby="script-heading"
      className="flex flex-col gap-4 rounded-[20px] border border-border bg-card p-6"
    >
      <h2 id="script-heading" className="text-lg font-bold">
        {failed ? "We couldn't draft your script" : "Draft your script"}
      </h2>
      <p className="text-muted-foreground">
        {failed
          ? (SCRIPT_ERROR_MESSAGES[script.error_code ?? ""] ?? SCRIPT_ERROR_MESSAGES.internal)
          : "We'll write what to say on each slide, sized to your time limit. You can edit it before you rehearse."}
      </p>
      <p className="text-sm text-muted-foreground">
        {STYLE_LABELS[settings.style]} · {settings.tone} tone ·{" "}
        {formatDuration(settings.timeLimitS)} limit, from your project settings.
      </p>
      {rubric === "unreviewed" ? (
        <p className="text-sm text-muted-foreground">
          Tip: review your rubric first so the script follows criteria you&apos;ve checked.
        </p>
      ) : rubric === "none" ? (
        <p className="text-sm text-muted-foreground">
          No rubric added, so the script will follow your slides only.
        </p>
      ) : null}
      {!online ? (
        <p role="status" className="rounded-xl bg-muted px-4 py-3 text-sm">
          You&apos;re offline. Reconnect to draft your script.
        </p>
      ) : null}
      <FormError message={error} />
      <Button size="lg" className="self-start" onClick={onDraft} disabled={busy || !online}>
        {busy ? "Starting…" : failed ? "Try again" : "Draft my script"}
      </Button>
    </section>
  );
}

function DraftingScript({ startedAt }: { startedAt: string }) {
  const router = useRouter();
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    const tick = setInterval(() => router.refresh(), 2000);
    const started = new Date(startedAt).getTime();
    const slowCheck = setInterval(() => setSlow(Date.now() - started > 90_000), 5000);
    return () => {
      clearInterval(tick);
      clearInterval(slowCheck);
    };
  }, [router, startedAt]);

  return (
    <section
      role="status"
      aria-live="polite"
      className="flex flex-col gap-3 rounded-[20px] border border-border bg-card p-6"
    >
      <div className="flex items-center gap-3">
        <span
          aria-hidden="true"
          className="size-5 animate-spin rounded-full border-3 border-accent border-t-primary motion-reduce:animate-none"
        />
        <h2 className="text-lg font-bold">Drafting your script…</h2>
      </div>
      <p className="text-muted-foreground">
        We&apos;re writing what to say on each slide and fitting it to your time limit. This usually
        takes under a minute.
      </p>
      {slow ? (
        <p className="text-sm text-muted-foreground">
          This is taking longer than usual. You can leave this page; we&apos;ll keep working.
        </p>
      ) : null}
    </section>
  );
}

type ViewProps = {
  projectId: string;
  script: ScriptSummary;
  segments: ScriptSegment[];
  slides: ScriptSlide[];
  timeLimitS: number;
  criteriaNames: Record<string, string>;
};

/** The drafted script, slide by slide. Editing happens in the prep workspace (F-17). */
export function ScriptView({
  projectId,
  script,
  segments,
  slides,
  timeLimitS,
  criteriaNames,
}: ViewProps) {
  const router = useRouter();
  const online = useOnline();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const total = segments.reduce((sum, s) => sum + s.est_seconds, 0);
  const over = total > timeLimitS;
  const bySlide = new Map(segments.map((s) => [s.slide_index, s]));

  async function onRedraft() {
    setBusy(true);
    setError(null);
    const result = await draftScript({ projectId });
    setBusy(false);
    if (!result.ok) return setError(result.message);
    router.refresh();
  }

  return (
    <section aria-labelledby="script-view-heading" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="script-view-heading" className="text-xl font-bold">
            Your script
          </h2>
          <p className="text-sm text-muted-foreground">
            {STYLE_LABELS[script.style]} · {script.tone} ·{" "}
            <span className={cn(over && "font-semibold text-attention-foreground")}>
              about {formatDuration(total)} of {formatDuration(timeLimitS)}
            </span>
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="ghost" onClick={onRedraft} disabled={busy || !online}>
            {busy ? "Starting…" : "Redraft"}
          </Button>
          <Link href={`/projects/${projectId}/prep`} className={buttonVariants()}>
            Open prep workspace
          </Link>
        </div>
      </div>
      {over ? (
        <p className="rounded-xl bg-attention-soft px-4 py-3 text-sm text-attention-foreground">
          This draft runs about {formatDuration(total - timeLimitS)} over your limit. Shorten slides
          or adjust time budgets in the prep workspace.
        </p>
      ) : null}
      {script.model === "mock" ? (
        <p className="rounded-xl bg-muted px-4 py-3 text-sm text-muted-foreground">
          Test mode: this draft comes from the offline test writer, not from Claude. Add the
          Anthropic API key for a real script.
        </p>
      ) : null}
      <FormError message={error} />

      <ol className="flex flex-col gap-3">
        {slides.map((slide) => {
          const seg = bySlide.get(slide.index);
          const blocks = seg ? segmentBlocks(seg.text) : null;
          const toFill = seg ? placeholders(seg.text) : [];
          const covers = (seg?.criteria_ids ?? [])
            .map((id) => criteriaNames[id])
            .filter((n): n is string => Boolean(n));
          return (
            <li
              key={slide.index}
              className="grid grid-cols-[200px_1fr] gap-5 rounded-2xl border border-border bg-card p-4"
            >
              {slide.imageUrl ? (
                // eslint-disable-next-line @next/next/no-img-element -- short-lived signed URLs
                <img
                  src={slide.imageUrl}
                  alt={`Slide ${slide.index}${slide.title ? `: ${slide.title}` : ""}`}
                  className="aspect-video w-full rounded-lg border border-border object-contain"
                  loading="lazy"
                />
              ) : (
                <div className="aspect-video w-full rounded-lg bg-muted" aria-hidden="true" />
              )}
              <div className="flex min-w-0 flex-col gap-2">
                <div className="flex items-baseline justify-between gap-3">
                  <h3 className="truncate font-semibold">
                    <span className="mr-2 text-sm font-semibold text-muted-foreground">
                      {slide.index}
                    </span>
                    {slide.title ?? "Untitled slide"}
                  </h3>
                  {seg ? (
                    <span className="shrink-0 text-sm text-muted-foreground tabular-nums">
                      about {formatDuration(seg.est_seconds)}
                    </span>
                  ) : null}
                </div>
                {!blocks || blocks.items.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No script for this slide.</p>
                ) : blocks.kind === "points" ? (
                  <ul className="list-disc space-y-1 pl-5 text-[15px] leading-relaxed">
                    {blocks.items.map((item, i) => (
                      <li key={i}>{item}</li>
                    ))}
                  </ul>
                ) : (
                  <div className="space-y-2 text-[15px] leading-relaxed">
                    {blocks.items.map((item, i) => (
                      <p key={i}>{item}</p>
                    ))}
                  </div>
                )}
                {toFill.length ? (
                  <p className="text-sm text-attention-foreground">Fill in: {toFill.join(", ")}</p>
                ) : null}
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  {seg?.keywords.map((k) => (
                    <span key={k} className="rounded-full bg-muted px-2.5 py-1 font-semibold">
                      {k}
                    </span>
                  ))}
                  {covers.length ? (
                    <span className="text-muted-foreground">Covers: {covers.join(", ")}</span>
                  ) : null}
                </div>
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
