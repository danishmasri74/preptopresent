import { z } from "zod";
import type { UploadPhase } from "@/lib/recording/uploader";

/**
 * Rehearsal analysis as the processing screen sees it (F-30). The worker writes these rows
 * (session_analysis, metrics, scores, feedback); the page reads them under RLS and parses them
 * here, so a malformed row shows as "not ready" rather than crashing the screen.
 */

export const STAGE_STATES = ["pending", "running", "done", "failed"] as const;
export type StageState = (typeof STAGE_STATES)[number];

const stageState = z.enum(STAGE_STATES).catch("pending");

export const analysisSchema = z.object({
  status: z.enum(["queued", "running", "ready", "failed"]),
  stages: z
    .object({ timing: stageState, speech: stageState, coaching: stageState })
    .catch({ timing: "pending", speech: "pending", coaching: "pending" }),
  error_code: z.string().nullable(),
});
export type Analysis = z.infer<typeof analysisSchema>;

export const metricSchema = z.object({
  key: z.string(),
  value: z.coerce.number().nullable(),
  score: z.coerce.number().nullable(),
  quality: z.enum(["ok", "low"]),
  slide_index: z.number().int().nullable(),
  detail: z.record(z.string(), z.unknown()).catch({}),
});
export type Metric = z.infer<typeof metricSchema>;

export const scoreSchema = z.object({
  category: z.enum(["voice", "language", "body", "content", "timing", "overall"]),
  value: z.coerce.number().nullable(),
  status: z.enum(["ok", "excluded", "low_confidence"]),
});
export type Score = z.infer<typeof scoreSchema>;

export const overviewSchema = z.object({
  summary: z.string(),
  strengths: z.array(z.object({ title: z.string(), detail: z.string() })).catch([]),
  focus_areas: z
    .array(z.object({ title: z.string(), detail: z.string(), next_action: z.string() }))
    .catch([]),
});
export type Overview = z.infer<typeof overviewSchema>;

/** Safe parse of a list of rows: drops rows that don't match instead of failing the page. */
export function parseRows<T>(schema: z.ZodType<T>, rows: unknown[] | null | undefined): T[] {
  return (rows ?? []).flatMap((row) => {
    const parsed = schema.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });
}

export type StepKey = "upload" | "timing" | "speech" | "coaching";
export type Step = { key: StepKey; label: string; state: StageState; note?: string };

const LABELS: Record<StepKey, string> = {
  upload: "Saving your recording",
  timing: "Timing",
  speech: "Listening to your speech",
  coaching: "Writing your coaching notes",
};

/**
 * The staged progress list. The upload step shows only until the audio is confirmed on the
 * server; its state comes from this tab's uploader when it knows the run, else "running".
 */
export function processingSteps(
  analysis: Analysis | null,
  audioReady: boolean,
  upload: UploadPhase | null,
): Step[] {
  const steps: Step[] = [];
  if (!audioReady) {
    const note =
      upload === "offline"
        ? "Waiting for your connection"
        : upload === "error" || upload === "retrying"
          ? "Retrying"
          : undefined;
    steps.push({
      key: "upload",
      label: LABELS.upload,
      state: upload === "error" ? "failed" : "running",
      note,
    });
  }
  const stages = analysis?.stages ?? { timing: "pending", speech: "pending", coaching: "pending" };
  for (const key of ["timing", "speech", "coaching"] as const) {
    const state = stages[key];
    // A coaching stage that failed still leaves scores; say so rather than alarm.
    const note =
      key === "coaching" && state === "failed" && analysis?.status === "ready"
        ? "Scores are ready; coaching notes didn't come through"
        : undefined;
    steps.push({ key, label: LABELS[key], state, note });
  }
  return steps;
}

/** True once nothing more will change without the user doing something. */
export function isSettled(analysis: Analysis | null): boolean {
  return analysis?.status === "ready" || analysis?.status === "failed";
}

export const ANALYSIS_ERRORS: Record<string, string> = {
  no_speech:
    "We couldn't hear any speech in this recording. Check your microphone is picked up in setup, then rehearse again.",
  audio_unreadable: "Your recording couldn't be read. Please rehearse again.",
  audio_missing: "Your recording didn't finish uploading. Open this page again on the same device.",
  transcribe_failed: "We couldn't listen to your recording just now.",
  internal: "Something went wrong while putting your feedback together.",
};

/** Retrying helps for provider and internal errors; not when there was nothing to hear. */
export function canRetry(code: string | null): boolean {
  return code !== "no_speech" && code !== "audio_unreadable";
}

export function errorMessage(code: string | null): string {
  return (code && ANALYSIS_ERRORS[code]) || ANALYSIS_ERRORS.internal;
}

/** The three speech numbers shown as soon as the speech stage is done. */
export function speechSnapshot(
  metrics: Metric[],
): { label: string; value: string; note: string }[] {
  const byKey = new Map(metrics.filter((m) => m.slide_index === null).map((m) => [m.key, m]));
  const out: { label: string; value: string; note: string }[] = [];
  const pace = byKey.get("pace_wpm");
  if (pace?.value != null && pace.quality === "ok") {
    out.push({ label: "Pace", value: `${Math.round(pace.value)} wpm`, note: "Aim for 130–160" });
  }
  const fillers = byKey.get("fillers_per_min");
  if (fillers?.value != null && fillers.quality === "ok") {
    const count = Number(fillers.detail.count ?? 0);
    out.push({
      label: "Filler words",
      value: `${fillers.value.toFixed(1)} / min`,
      note: `${count} in total · aim for 2 or fewer a minute`,
    });
  }
  const pauses = byKey.get("long_pauses_per_5min");
  if (pauses?.value != null && pauses.quality === "ok") {
    const count = Number(pauses.detail.count ?? 0);
    out.push({
      label: "Long pauses",
      value: String(count),
      note: count === 0 ? "No stalls of 3 seconds or more" : "Pauses of 3 seconds or more",
    });
  }
  return out;
}

/** Seconds per slide with its budget, from the timing stage. */
export function slideTimes(
  metrics: Metric[],
): { slide: number; seconds: number; budget: number | null; over: boolean }[] {
  return metrics
    .filter((m) => m.key === "slide_time_s" && m.slide_index !== null && m.value !== null)
    .map((m) => ({
      slide: m.slide_index as number,
      seconds: m.value as number,
      budget: typeof m.detail.budget_s === "number" ? m.detail.budget_s : null,
      over: m.detail.over_budget === true,
    }))
    .sort((a, b) => a.slide - b.slide);
}
