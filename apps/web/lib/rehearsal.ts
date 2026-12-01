import { z } from "zod";

/** One slide as the rehearsal screens need it (slide image plus its script segment, if any). */
export type RehearsalSlide = {
  index: number;
  title: string | null;
  imageUrl: string | null;
  text: string;
  keywords: string[];
  budgetSeconds: number;
};

export type ScriptMode = "full" | "keywords" | "hidden";
export type SessionType = "full" | "range";

export const SCRIPT_MODE_LABELS: Record<ScriptMode, string> = {
  full: "Full script",
  keywords: "Keywords only",
  hidden: "Hidden",
};

export const startSessionSchema = z
  .object({
    projectId: z.uuid(),
    type: z.enum(["full", "range"]),
    slideFrom: z.number().int().min(1).nullable(),
    slideTo: z.number().int().min(1).nullable(),
    script: z.enum(["full", "keywords", "hidden"]),
    showCamera: z.boolean(),
    saveVideo: z.boolean(),
    audioOnly: z.boolean(),
    confidence: z.number().int().min(1).max(5),
  })
  .refine(
    (v) =>
      v.type === "full" || (v.slideFrom !== null && v.slideTo !== null && v.slideFrom <= v.slideTo),
    { message: "Choose a slide range." },
  );

export type SlideEvent = { t_ms: number; slide: number; kind: "enter" | "pause" | "resume" };

export const finishSessionSchema = z.object({
  projectId: z.uuid(),
  sessionId: z.uuid(),
  durationMs: z.number().int().min(0).max(1_200_000),
  endedBy: z.enum(["user", "time_limit"]),
  events: z
    .array(
      z.object({
        t_ms: z.number().int().min(0).max(1_200_000),
        slide: z.number().int().min(1),
        kind: z.enum(["enter", "pause", "resume"]),
      }),
    )
    .max(5000),
});

/** Talks under a minute are kept but never scored (fixed product decision). */
export const MIN_SCORED_MS = 60_000;
/** The "about 1 minute left" warning (F-25), shown only for talks of 2 minutes or more. */
export const WARN_LEFT_MS = 60_000;

// ---------------------------------------------------------------------------
// Speaking clock: elapsed time excluding pauses, so the slide timeline lines up with the audio
// (which also pauses).
// ---------------------------------------------------------------------------
export type Clock = { startedAt: number; pausedAt: number | null; pausedTotal: number };

export function startClock(now: number): Clock {
  return { startedAt: now, pausedAt: null, pausedTotal: 0 };
}

export function elapsed(clock: Clock, now: number): number {
  return Math.max(0, (clock.pausedAt ?? now) - clock.startedAt - clock.pausedTotal);
}

export function pauseClock(clock: Clock, now: number): Clock {
  return clock.pausedAt === null ? { ...clock, pausedAt: now } : clock;
}

export function resumeClock(clock: Clock, now: number): Clock {
  if (clock.pausedAt === null) return clock;
  return { ...clock, pausedAt: null, pausedTotal: clock.pausedTotal + (now - clock.pausedAt) };
}

/** "4:12" (or "12:05"); negative values show as 0:00. */
export function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** Slides a session covers: all of them, or the chosen range. */
export function sessionSlides(
  slides: RehearsalSlide[],
  type: SessionType,
  from: number | null,
  to: number | null,
): RehearsalSlide[] {
  if (type === "full" || from === null || to === null) return slides;
  return slides.filter((s) => s.index >= from && s.index <= to);
}

/** Planned time for a set of slides, from the script's time budgets (0 when there's no script). */
export function plannedSeconds(slides: RehearsalSlide[]): number {
  return slides.reduce((sum, s) => sum + s.budgetSeconds, 0);
}

/** Teleprompter lines for a slide (F-24): keywords, the full script, or nothing. */
export function teleprompterLines(slide: RehearsalSlide, mode: ScriptMode): string[] {
  if (mode === "hidden") return [];
  if (mode === "full") {
    return slide.text
      .split(/\n+/)
      .map((l) => l.trim())
      .filter(Boolean);
  }
  if (slide.keywords.length) return slide.keywords;
  // No keywords (older drafts): fall back to the first words of each line of the script.
  return slide.text
    .split(/\n+/)
    .map((l) => l.replace(/^[-•]\s*/, "").trim())
    .filter(Boolean)
    .slice(0, 4)
    .map((l) => (l.split(/\s+/).length > 8 ? `${l.split(/\s+/).slice(0, 8).join(" ")}…` : l));
}

// ---------------------------------------------------------------------------
// Setup checks (F-20)
// ---------------------------------------------------------------------------
export type LightingCheck = "dark" | "ok" | "bright";

/** Average brightness (0–255) of a small camera frame → a lighting verdict. */
export function lightingFromLuma(avg: number): LightingCheck {
  if (avg < 55) return "dark";
  if (avg > 225) return "bright";
  return "ok";
}

/** Average luma of RGBA pixel data (Rec. 601 weights). */
export function averageLuma(rgba: Uint8ClampedArray): number {
  let sum = 0;
  const n = rgba.length / 4;
  for (let i = 0; i < rgba.length; i += 4) {
    sum += 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
  }
  return n ? sum / n : 0;
}

/** Root-mean-square level of time-domain samples (−1..1), scaled to 0..1 for a meter. */
export function micLevel(samples: Float32Array): number {
  let sum = 0;
  for (const s of samples) sum += s * s;
  const rms = Math.sqrt(sum / Math.max(1, samples.length));
  return Math.min(1, rms * 6);
}

/** A speaking voice reaches this meter level; quieter means the mic is too far or muted. */
export const MIC_OK_LEVEL = 0.08;

export type MediaProblem = "camera_blocked" | "mic_blocked" | "no_mic" | "in_use" | "unsupported";

/** Maps getUserMedia errors to the recovery screen to show (F-22). */
export function mediaProblem(error: unknown, gotAudio: boolean): MediaProblem {
  const name = error instanceof DOMException || error instanceof Error ? error.name : "";
  if (gotAudio) return "camera_blocked";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "no_mic";
  if (name === "NotReadableError" || name === "AbortError") return "in_use";
  if (name === "NotAllowedError" || name === "SecurityError") return "mic_blocked";
  return "unsupported";
}

/**
 * Speaking time per slide from the timeline (pauses excluded, since t_ms already excludes them).
 * Returns slide index → milliseconds, in the order slides were first shown.
 */
export function slideDurations(events: SlideEvent[], endMs: number): Map<number, number> {
  const out = new Map<number, number>();
  let current: { slide: number; since: number } | null = null;
  for (const e of events) {
    if (e.kind !== "enter") continue;
    if (current) out.set(current.slide, (out.get(current.slide) ?? 0) + e.t_ms - current.since);
    if (!out.has(e.slide)) out.set(e.slide, 0);
    current = { slide: e.slide, since: e.t_ms };
  }
  if (current)
    out.set(current.slide, (out.get(current.slide) ?? 0) + Math.max(0, endMs - current.since));
  return out;
}
