import { describe, expect, it } from "vitest";
import {
  type RehearsalSlide,
  averageLuma,
  elapsed,
  finishSessionSchema,
  formatClock,
  lightingFromLuma,
  mediaProblem,
  micLevel,
  pauseClock,
  plannedSeconds,
  resumeClock,
  sessionSlides,
  slideDurations,
  startClock,
  startSessionSchema,
  teleprompterLines,
} from "./rehearsal";

const slide = (index: number, over: Partial<RehearsalSlide> = {}): RehearsalSlide => ({
  index,
  title: `Slide ${index}`,
  imageUrl: null,
  text: "",
  keywords: [],
  budgetSeconds: 30,
  ...over,
});

describe("speaking clock", () => {
  it("excludes paused time", () => {
    let c = startClock(1000);
    expect(elapsed(c, 4000)).toBe(3000);
    c = pauseClock(c, 4000);
    expect(elapsed(c, 9000)).toBe(3000);
    c = pauseClock(c, 9500); // pausing twice changes nothing
    c = resumeClock(c, 10_000);
    expect(elapsed(c, 12_000)).toBe(5000);
    expect(resumeClock(c, 13_000)).toBe(c);
  });

  it("formats minutes and seconds", () => {
    expect(formatClock(252_400)).toBe("4:12");
    expect(formatClock(900_000)).toBe("15:00");
    expect(formatClock(-5)).toBe("0:00");
  });
});

describe("slides and timing", () => {
  const deck = [1, 2, 3, 4].map((i) => slide(i));

  it("picks the session's slides and sums their budgets", () => {
    expect(sessionSlides(deck, "full", 2, 3)).toHaveLength(4);
    const range = sessionSlides(deck, "range", 2, 3);
    expect(range.map((s) => s.index)).toEqual([2, 3]);
    expect(plannedSeconds(range)).toBe(60);
  });

  it("adds up time per slide from the timeline, including revisits", () => {
    const times = slideDurations(
      [
        { t_ms: 0, slide: 1, kind: "enter" },
        { t_ms: 20_000, slide: 2, kind: "enter" },
        { t_ms: 25_000, slide: 2, kind: "pause" },
        { t_ms: 25_000, slide: 2, kind: "resume" },
        { t_ms: 50_000, slide: 1, kind: "enter" },
        { t_ms: 55_000, slide: 2, kind: "enter" },
      ],
      70_000,
    );
    expect([...times.entries()]).toEqual([
      [1, 25_000],
      [2, 45_000],
    ]);
  });
});

describe("teleprompter", () => {
  const s = slide(1, {
    text: "- Greet the panel and give your name\n\n- Say why presenting matters to every single student here today",
    keywords: [],
  });

  it("shows keywords, the full script, or nothing", () => {
    expect(teleprompterLines({ ...s, keywords: ["greeting", "why"] }, "keywords")).toEqual([
      "greeting",
      "why",
    ]);
    expect(teleprompterLines(s, "full")).toHaveLength(2);
    expect(teleprompterLines(s, "hidden")).toEqual([]);
  });

  it("falls back to short lines from the script when there are no keywords", () => {
    expect(teleprompterLines(s, "keywords")).toEqual([
      "Greet the panel and give your name",
      "Say why presenting matters to every single student…",
    ]);
  });
});

describe("setup checks", () => {
  it("judges lighting from brightness", () => {
    expect(lightingFromLuma(20)).toBe("dark");
    expect(lightingFromLuma(120)).toBe("ok");
    expect(lightingFromLuma(250)).toBe("bright");
    expect(averageLuma(new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255]))).toBeCloseTo(
      127.5,
    );
  });

  it("scales the mic level and caps it at 1", () => {
    expect(micLevel(new Float32Array(100))).toBe(0);
    expect(micLevel(new Float32Array(100).fill(0.5))).toBe(1);
    expect(micLevel(new Float32Array(100).fill(0.05))).toBeCloseTo(0.3);
  });

  it("maps device errors to the right recovery screen", () => {
    const err = (name: string) => new DOMException("x", name);
    expect(mediaProblem(err("NotAllowedError"), true)).toBe("camera_blocked");
    expect(mediaProblem(err("NotAllowedError"), false)).toBe("mic_blocked");
    expect(mediaProblem(err("NotFoundError"), false)).toBe("no_mic");
    expect(mediaProblem(err("NotReadableError"), false)).toBe("in_use");
    expect(mediaProblem(new Error("weird"), false)).toBe("unsupported");
  });
});

describe("validation", () => {
  const base = {
    projectId: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
    type: "range" as const,
    slideFrom: 2,
    slideTo: 4,
    script: "keywords" as const,
    showCamera: false,
    saveVideo: true,
    audioOnly: false,
    confidence: 3,
  };

  it("requires a valid range and a confidence of 1 to 5", () => {
    expect(startSessionSchema.safeParse(base).success).toBe(true);
    expect(startSessionSchema.safeParse({ ...base, slideFrom: 5 }).success).toBe(false);
    expect(startSessionSchema.safeParse({ ...base, slideTo: null }).success).toBe(false);
    expect(
      startSessionSchema.safeParse({ ...base, type: "full", slideFrom: null, slideTo: null })
        .success,
    ).toBe(true);
    expect(startSessionSchema.safeParse({ ...base, confidence: 6 }).success).toBe(false);
  });

  it("bounds the timeline it saves", () => {
    const ok = {
      projectId: base.projectId,
      sessionId: base.projectId,
      durationMs: 61_000,
      endedBy: "user",
      events: [{ t_ms: 0, slide: 1, kind: "enter" }],
    };
    expect(finishSessionSchema.safeParse(ok).success).toBe(true);
    expect(
      finishSessionSchema.safeParse({ ...ok, events: [{ t_ms: -1, slide: 1, kind: "enter" }] })
        .success,
    ).toBe(false);
  });
});
