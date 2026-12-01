import { describe, expect, it } from "vitest";
import {
  type Analysis,
  type Metric,
  analysisSchema,
  canRetry,
  errorMessage,
  isSettled,
  metricSchema,
  parseRows,
  processingSteps,
  slideTimes,
  speechSnapshot,
} from "./analysis";

const analysis = (over: Partial<Analysis> = {}): Analysis => ({
  status: "running",
  stages: { timing: "done", speech: "running", coaching: "pending" },
  error_code: null,
  ...over,
});

const metric = (over: Partial<Metric>): Metric => ({
  key: "x",
  value: null,
  score: null,
  quality: "ok",
  slide_index: null,
  detail: {},
  ...over,
});

describe("processingSteps", () => {
  it("shows the upload first until the audio is confirmed", () => {
    const steps = processingSteps(null, false, "uploading");
    expect(steps.map((s) => [s.key, s.state])).toEqual([
      ["upload", "running"],
      ["timing", "pending"],
      ["speech", "pending"],
      ["coaching", "pending"],
    ]);
    expect(processingSteps(null, false, "offline")[0].note).toBe("Waiting for your connection");
    expect(processingSteps(null, false, "error")[0].state).toBe("failed");
  });

  it("drops the upload step once the server has the audio", () => {
    const steps = processingSteps(analysis(), true, null);
    expect(steps.map((s) => s.key)).toEqual(["timing", "speech", "coaching"]);
    expect(steps.map((s) => s.state)).toEqual(["done", "running", "pending"]);
  });

  it("explains a coaching failure on a report that still has scores", () => {
    const steps = processingSteps(
      analysis({ status: "ready", stages: { timing: "done", speech: "done", coaching: "failed" } }),
      true,
      null,
    );
    expect(steps[2].note).toMatch(/Scores are ready/);
  });
});

describe("parsing rows", () => {
  it("keeps good rows, coerces numeric strings and drops broken ones", () => {
    const rows = parseRows(metricSchema, [
      {
        key: "pace_wpm",
        value: "134.3",
        score: "100",
        quality: "ok",
        slide_index: null,
        detail: {},
      },
      { key: "bad", value: 1, score: null, quality: "weird", slide_index: null, detail: {} },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].value).toBe(134.3);
  });

  it("treats unknown stage states as pending", () => {
    const parsed = analysisSchema.parse({
      status: "running",
      stages: { timing: "done", speech: "exploded", coaching: "pending" },
      error_code: null,
    });
    expect(parsed.stages.speech).toBe("pending");
  });
});

describe("results", () => {
  it("summarises speech only from reliable metrics", () => {
    const out = speechSnapshot([
      metric({ key: "pace_wpm", value: 134.3 }),
      metric({ key: "fillers_per_min", value: 2.08, detail: { count: 3 } }),
      metric({ key: "long_pauses_per_5min", value: 0, detail: { count: 0 } }),
    ]);
    expect(out.map((s) => s.value)).toEqual(["134 wpm", "2.1 / min", "0"]);
    expect(speechSnapshot([metric({ key: "pace_wpm", value: 50, quality: "low" })])).toEqual([]);
  });

  it("lists slide times in slide order with their budgets", () => {
    const out = slideTimes([
      metric({ key: "slide_time_s", value: 23, slide_index: 2, detail: { budget_s: 30 } }),
      metric({
        key: "slide_time_s",
        value: 40,
        slide_index: 1,
        detail: { budget_s: 25, over_budget: true },
      }),
      metric({ key: "slide_pace_wpm", value: 90, slide_index: 1 }),
    ]);
    expect(out).toEqual([
      { slide: 1, seconds: 40, budget: 25, over: true },
      { slide: 2, seconds: 23, budget: 30, over: false },
    ]);
  });

  it("knows when nothing more will change and which failures can be retried", () => {
    expect(isSettled(analysis())).toBe(false);
    expect(isSettled(analysis({ status: "ready" }))).toBe(true);
    expect(canRetry("transcribe_failed")).toBe(true);
    expect(canRetry("no_speech")).toBe(false);
    expect(errorMessage("no_speech")).toMatch(/couldn't hear/);
    expect(errorMessage("unknown_code")).toMatch(/Something went wrong/);
  });
});
