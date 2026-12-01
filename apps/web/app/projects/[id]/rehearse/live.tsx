"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  type Clock,
  MIN_SCORED_MS,
  type RehearsalSlide,
  type ScriptMode,
  type SlideEvent,
  WARN_LEFT_MS,
  elapsed as elapsedOf,
  formatClock,
  pauseClock,
  resumeClock,
  slideDurations,
  startClock,
  teleprompterLines,
} from "@/lib/rehearsal";
import { cn } from "@/lib/utils";

export type LiveResult = {
  durationMs: number;
  endedBy: "user" | "time_limit";
  events: SlideEvent[];
};

type Props = {
  slides: RehearsalSlide[];
  totalSlides: number;
  timeLimitMs: number;
  scriptMode: ScriptMode;
  stream: MediaStream | null;
  showCamera: boolean;
  onFinish: (result: LiveResult) => void;
  /** The recorder pauses and resumes with the clock. */
  onPauseChange?: (paused: boolean) => void;
  /** Latest timeline, kept with the recording so a crashed tab can still be finished. */
  onTimeline?: (timeline: { durationMs: number; events: SlideEvent[] }) => void;
};

const INTERACTIVE = new Set(["BUTTON", "A", "INPUT", "SELECT", "TEXTAREA", "SUMMARY"]);

/** Live rehearsal in dark focus mode (F-24) with time warnings and auto-stop (F-25). */
export function Live({
  slides,
  totalSlides,
  timeLimitMs,
  scriptMode,
  stream,
  showCamera,
  onFinish,
  onPauseChange,
  onTimeline,
}: Props) {
  // The clock and the timeline are state so the screen re-renders from them; `done` only guards
  // against finishing twice.
  const [clock, setClock] = useState<Clock>(() => startClock(performance.now()));
  const [events, setEvents] = useState<SlideEvent[]>(() => [
    { t_ms: 0, slide: slides[0].index, kind: "enter" },
  ]);
  const [now, setNow] = useState(() => performance.now());
  const done = useRef(false);
  const [pos, setPos] = useState(0);
  const [confirmShort, setConfirmShort] = useState(false);
  const resumeButton = useRef<HTMLButtonElement>(null);

  const paused = clock.pausedAt !== null;
  const elapsedMs = elapsedOf(clock, now);
  const slide = slides[pos];
  const leftMs = timeLimitMs - elapsedMs;
  const warn = timeLimitMs >= 2 * WARN_LEFT_MS && leftMs <= WARN_LEFT_MS;

  const finish = useCallback(
    (endedBy: LiveResult["endedBy"]) => {
      if (done.current) return;
      done.current = true;
      onFinish({
        durationMs: Math.min(elapsedOf(clock, performance.now()), timeLimitMs),
        endedBy,
        events,
      });
    },
    [onFinish, timeLimitMs, clock, events],
  );

  useEffect(() => {
    const tick = setInterval(() => setNow(performance.now()), 250);
    return () => clearInterval(tick);
  }, []);

  useEffect(() => {
    onTimeline?.({ durationMs: Math.round(Math.min(elapsedMs, timeLimitMs)), events });
  }, [onTimeline, elapsedMs, timeLimitMs, events]);

  // Load every slide image up front, so changing slides mid-talk never shows the previous one.
  useEffect(() => {
    const preloaded = slides
      .filter((s) => s.imageUrl)
      .map((s) => {
        const img = new Image();
        img.src = s.imageUrl!;
        return img;
      });
    return () => preloaded.forEach((img) => (img.src = ""));
  }, [slides]);

  // Automatic stop at the time limit.
  useEffect(() => {
    if (!paused && elapsedMs >= timeLimitMs) finish("time_limit");
  }, [elapsedMs, paused, timeLimitMs, finish]);

  const event = useCallback(
    (kind: SlideEvent["kind"], slideIndex: number, at: Clock, t: number): SlideEvent => ({
      t_ms: Math.round(elapsedOf(at, t)),
      slide: slideIndex,
      kind,
    }),
    [],
  );

  const go = useCallback(
    (delta: number) => {
      if (paused || done.current) return;
      const next = Math.min(slides.length - 1, Math.max(0, pos + delta));
      if (next === pos) return;
      const t = performance.now();
      setEvents((list) => [...list, event("enter", slides[next].index, clock, t)]);
      setPos(next);
    },
    [paused, slides, pos, clock, event],
  );

  const togglePause = useCallback(() => {
    if (done.current) return;
    const t = performance.now();
    if (paused) {
      const resumed = resumeClock(clock, t);
      setEvents((list) => [...list, event("resume", slide.index, resumed, t)]);
      setClock(resumed);
      onPauseChange?.(false);
    } else {
      setEvents((list) => [...list, event("pause", slide.index, clock, t)]);
      setClock(pauseClock(clock, t));
      onPauseChange?.(true);
    }
    setNow(t);
  }, [paused, clock, slide, event, onPauseChange]);

  useEffect(() => {
    if (paused) resumeButton.current?.focus();
  }, [paused]);

  // Keyboard slide control: → / Space next, ← back. Space on a focused button presses it instead.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (confirmShort || e.altKey || e.ctrlKey || e.metaKey) return;
      const target = e.target as HTMLElement | null;
      const onControl = target ? INTERACTIVE.has(target.tagName) : false;
      if (e.key === "ArrowRight" || e.key === "PageDown" || (e.key === " " && !onControl)) {
        e.preventDefault();
        go(1);
      } else if (e.key === "ArrowLeft" || e.key === "PageUp") {
        e.preventDefault();
        go(-1);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go, confirmShort]);

  function onFinishClick() {
    if (elapsedMs < MIN_SCORED_MS) setConfirmShort(true);
    else finish("user");
  }

  const lines = teleprompterLines(slide, scriptMode);
  const nextSlide = slides[pos + 1];
  const onThisSlide = slideDurations(events, elapsedMs).get(slide.index) ?? 0;
  const overBudget = slide.budgetSeconds > 0 && onThisSlide > slide.budgetSeconds * 1000;

  return (
    <div className="fixed inset-0 z-40 flex flex-col overflow-y-auto bg-[#0F1115] text-[#F2F3F5]">
      <header className="flex flex-wrap items-center gap-5 px-8 py-4">
        <span className={cn("flex items-center gap-2 font-semibold", warn && "text-[#F6C99A]")}>
          <span aria-hidden="true" className="size-2.5 rounded-full bg-[#F2A65A]" />
          <span>
            <span className="sr-only">Time </span>
            {formatClock(elapsedMs)}{" "}
            <span className={cn("font-normal", warn ? "" : "text-[#A3A9B5]")}>
              / {formatClock(timeLimitMs)}
            </span>
          </span>
        </span>
        {warn ? (
          <span
            role="status"
            className="rounded-full bg-[#2B2218] px-3 py-1 text-[13px] font-semibold text-[#F6C99A]"
          >
            About 1 minute left
          </span>
        ) : null}
        <span className="text-[#A3A9B5]" aria-live="polite">
          Slide {slide.index} of {totalSlides}
          <span className="sr-only">: {slide.title ?? "untitled"}</span>
        </span>
        <span className="ml-auto flex gap-2.5">
          <button
            type="button"
            onClick={togglePause}
            className="inline-flex min-h-11 items-center rounded-xl border border-[#343945] px-[18px] font-semibold hover:bg-[#1F232C] focus-visible:ring-3 focus-visible:ring-[#AEB7FF]/60 focus-visible:outline-none"
          >
            {paused ? "Resume" : "Pause"}
          </button>
          <button
            type="button"
            onClick={onFinishClick}
            className="inline-flex min-h-11 items-center rounded-xl border border-[#F2F3F5] bg-[#F2F3F5] px-[18px] font-semibold text-[#0F1115] hover:bg-white focus-visible:ring-3 focus-visible:ring-[#AEB7FF]/60 focus-visible:outline-none"
          >
            Finish
          </button>
        </span>
      </header>
      <div className="h-[3px] bg-[#1F232B]" aria-hidden="true">
        <div
          className={cn("h-full", warn ? "bg-[#E9A766]" : "bg-[#6E7BF2]")}
          style={{ width: `${Math.min(100, (elapsedMs / timeLimitMs) * 100)}%` }}
        />
      </div>

      <div className="flex flex-1 flex-wrap items-center gap-10 px-8 py-10">
        <section
          className="flex min-w-0 flex-[3_1_600px] flex-col items-center gap-5"
          aria-label="Current slide"
        >
          <div className="relative w-full">
            {slide.imageUrl ? (
              // eslint-disable-next-line @next/next/no-img-element -- signed Storage URL, already sized
              <img
                src={slide.imageUrl}
                alt={`Slide ${slide.index}${slide.title ? `: ${slide.title}` : ""}`}
                className="aspect-video w-full rounded-[14px] bg-white object-contain"
              />
            ) : (
              <div className="flex aspect-video w-full items-center justify-center rounded-[14px] bg-white p-12 text-[40px] font-bold text-[#1E2A78]">
                {slide.title ?? `Slide ${slide.index}`}
              </div>
            )}
            {paused ? (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 rounded-[14px] bg-[#0F1115]/85">
                <p className="text-2xl font-bold">Paused</p>
                <p className="text-sm text-[#A3A9B5]">The clock has stopped. Take a breath.</p>
                <button
                  ref={resumeButton}
                  type="button"
                  onClick={togglePause}
                  className="inline-flex min-h-11 items-center rounded-xl bg-[#F2F3F5] px-6 font-semibold text-[#0F1115] focus-visible:ring-3 focus-visible:ring-[#AEB7FF]/60 focus-visible:outline-none"
                >
                  Resume
                </button>
              </div>
            ) : null}
          </div>
          <p className="text-[13px] text-[#6F7684]">→ or Space for the next slide · ← to go back</p>
        </section>

        <aside className="flex min-w-0 flex-[1_1_300px] flex-col gap-9" aria-label="Your notes">
          {lines.length ? (
            <div
              className={cn(
                "flex flex-col",
                scriptMode === "full" && "max-h-[50vh] overflow-y-auto pr-2",
              )}
            >
              {lines.map((line, i) => (
                <p
                  key={i}
                  className={cn(
                    "py-1.5 leading-normal",
                    scriptMode === "keywords" ? "text-xl font-semibold" : "text-lg text-[#D7DAE0]",
                  )}
                >
                  {line}
                </p>
              ))}
            </div>
          ) : scriptMode !== "hidden" ? (
            <p className="text-[#6F7684]">No script for this slide.</p>
          ) : null}

          <div className="flex flex-col gap-1.5 text-sm">
            {slide.budgetSeconds > 0 ? (
              <p className={cn(overBudget ? "font-semibold text-[#F6C99A]" : "text-[#A3A9B5]")}>
                {formatClock(onThisSlide)} on this slide · planned{" "}
                {formatClock(slide.budgetSeconds * 1000)}
              </p>
            ) : null}
            {nextSlide ? (
              <p className="text-[#6F7684]">
                Next: {nextSlide.title ?? `Slide ${nextSlide.index}`}
              </p>
            ) : (
              <p className="text-[#6F7684]">Last slide</p>
            )}
          </div>

          {warn ? (
            <div className="flex flex-col gap-1.5 rounded-[14px] border border-[#262A33] p-4">
              <p className="font-semibold">Your rehearsal stops at {formatClock(timeLimitMs)}</p>
              <p className="text-[13px] leading-normal text-[#A3A9B5]">
                Wrap up with your conclusion. Everything up to that point is saved.
              </p>
            </div>
          ) : null}

          {showCamera && stream ? (
            <video
              ref={(el) => {
                if (el && el.srcObject !== stream) el.srcObject = stream;
              }}
              autoPlay
              muted
              playsInline
              aria-label="Your camera"
              className="aspect-video w-48 -scale-x-100 rounded-xl object-cover"
            />
          ) : null}
        </aside>
      </div>

      <AlertDialog open={confirmShort} onOpenChange={setConfirmShort}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Finish under a minute?</AlertDialogTitle>
            <AlertDialogDescription>
              Talks shorter than a minute don&apos;t get a score. You can keep going, or finish now
              and rehearse again later.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep going</AlertDialogCancel>
            <AlertDialogAction onClick={() => finish("user")}>Finish anyway</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
