import { describe, expect, it } from "vitest";
import { formatDuration, placeholders, segmentBlocks } from "./scripts";

describe("scripts", () => {
  it("formats durations as minutes and seconds", () => {
    expect(formatDuration(0)).toBe("0:00");
    expect(formatDuration(75)).toBe("1:15");
    expect(formatDuration(900)).toBe("15:00");
    expect(formatDuration(59.6)).toBe("1:00");
  });

  it("shows key points as a list and a full script as paragraphs", () => {
    expect(segmentBlocks("- First point\n-   Second point\n")).toEqual({
      kind: "points",
      items: ["First point", "Second point"],
    });
    expect(segmentBlocks("Good morning.\n\nToday I'll cover three things.")).toEqual({
      kind: "paragraphs",
      items: ["Good morning.", "Today I'll cover three things."],
    });
    expect(segmentBlocks("- A point\nA sentence").kind).toBe("paragraphs");
    expect(segmentBlocks("")).toEqual({ kind: "paragraphs", items: [] });
  });

  it("finds placeholders the student should fill in", () => {
    expect(
      placeholders("We asked [your sample size] students, [your sample size] replied [x]"),
    ).toEqual(["[your sample size]"]);
    expect(placeholders("No placeholders here")).toEqual([]);
  });
});
