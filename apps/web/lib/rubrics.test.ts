import { describe, expect, it } from "vitest";
import {
  MAX_RUBRIC_BYTES,
  coverageView,
  draftProblems,
  formatSlides,
  parseWeight,
  saveRubricSchema,
  formatWeight,
  pasteRubricSchema,
  rubricFileType,
  rubricPath,
  validateRubricFile,
  weightTotal,
} from "./rubrics";

function file(name: string, type = "", size = 1000) {
  const f = new File(["x"], name, { type });
  Object.defineProperty(f, "size", { value: size });
  return f;
}

describe("rubric files", () => {
  it("recognises accepted types by extension or MIME type", () => {
    expect(rubricFileType(file("rubric.PDF"))).toEqual({ mime: "application/pdf", ext: "pdf" });
    expect(rubricFileType(file("photo.jpeg"))).toEqual({ mime: "image/jpeg", ext: "jpg" });
    expect(rubricFileType(file("scan", "image/png"))).toEqual({ mime: "image/png", ext: "png" });
    expect(rubricFileType(file("brief.docx"))?.ext).toBe("docx");
    expect(rubricFileType(file("old.doc", "application/msword"))).toBeNull();
  });

  it("explains what's wrong with a file before uploading", () => {
    expect(validateRubricFile(null)).toMatch(/choose/i);
    expect(validateRubricFile(file("notes.txt", "text/plain"))).toMatch(/paste the text/i);
    expect(validateRubricFile(file("big.pdf", "", MAX_RUBRIC_BYTES + 1))).toMatch(/20 MB/);
    expect(validateRubricFile(file("empty.pdf", "", 0))).toMatch(/empty/);
    expect(validateRubricFile(file("ok.pdf"))).toBeNull();
  });

  it("stores files under the user's project folder", () => {
    expect(rubricPath("u", "p", "r", "pdf")).toBe("u/p/rubric-r.pdf");
  });
});

describe("pasted rubrics", () => {
  const projectId = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

  it("needs real content and has an upper limit", () => {
    expect(pasteRubricSchema.safeParse({ projectId, text: "  too short " }).success).toBe(false);
    expect(pasteRubricSchema.safeParse({ projectId, text: "x".repeat(20_001) }).success).toBe(
      false,
    );
    const ok = pasteRubricSchema.safeParse({
      projectId,
      text: "  1. Delivery - 20%  clear voice ",
    });
    expect(ok.success && ok.data.text).toBe("1. Delivery - 20%  clear voice");
  });
});

describe("weights", () => {
  it("totals without floating-point noise and formats percentages", () => {
    expect(weightTotal([{ weight: 33.33 }, { weight: 33.33 }, { weight: 33.34 }])).toBe(100);
    expect(formatWeight(25)).toBe("25%");
    expect(formatWeight(12.5)).toBe("12.5%");
    expect(formatWeight(33.33)).toBe("33.3%");
  });
});

describe("rubric review", () => {
  const d = (weight: string, name = "Criterion") => ({
    key: name + weight,
    id: null,
    name,
    weight,
    description: "",
  });

  it("parses weights typed with or without a percent sign", () => {
    expect(parseWeight("20")).toBe(20);
    expect(parseWeight(" 12.5% ")).toBe(12.5);
    expect(parseWeight("101")).toBeNull();
    expect(parseWeight("1.234")).toBeNull();
    expect(parseWeight("ten")).toBeNull();
    expect(parseWeight("")).toBeNull();
  });

  it("names the first problem that stops confirming", () => {
    expect(draftProblems([d("60"), d("40")])).toEqual([]);
    expect(draftProblems([d("60"), d("50")])[0]).toMatch(/110%/);
    expect(draftProblems([d("abc"), d("40")])[0]).toMatch(/numbers from 0 to 100/);
    expect(draftProblems([d("100", "  ")])[0]).toMatch(/needs a name/);
    expect(draftProblems([])[0]).toMatch(/at least one/);
  });

  it("checks the total on the server-side schema too", () => {
    const rubricId = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
    const c = (weight: number) => ({ id: null, name: "A", weight, description: "" });
    expect(
      saveRubricSchema.safeParse({ rubricId, criteria: [c(33.33), c(33.33), c(33.34)] }).success,
    ).toBe(true);
    expect(saveRubricSchema.safeParse({ rubricId, criteria: [c(50), c(40)] }).success).toBe(false);
    expect(saveRubricSchema.safeParse({ rubricId, criteria: [c(100.5)] }).success).toBe(false);
  });

  it("describes slide ranges", () => {
    expect(formatSlides([3, 2])).toBe("slides 2–3");
    expect(formatSlides([2, 5, 6])).toBe("slides 2, 5–6");
    expect(formatSlides([4])).toBe("slide 4");
    expect(formatSlides([])).toBe("");
  });

  it("turns coverage into a message with a tone", () => {
    expect(
      coverageView({ coverage: "covered", coverage_slides: [2, 3], coverage_note: null }),
    ).toEqual({
      tone: "good",
      text: "Well covered · slides 2–3",
    });
    expect(
      coverageView({ coverage: "partial", coverage_slides: [8], coverage_note: "No evaluation." }),
    ).toEqual({ tone: "attention", text: "Partly covered · slide 8. No evaluation." });
    expect(
      coverageView({
        coverage: "needs_details",
        coverage_slides: [2, 3],
        coverage_note: "Fill in the survey statistic on slide 2.",
      }),
    ).toEqual({
      tone: "attention",
      text: "Covered once you fill in the details · slides 2–3. Fill in the survey statistic on slide 2.",
    });
    expect(
      coverageView({ coverage: "missing", coverage_slides: [], coverage_note: null })?.text,
    ).toBe("Not covered by any slide");
    expect(
      coverageView({ coverage: "not_in_slides", coverage_slides: [], coverage_note: null })?.tone,
    ).toBe("neutral");
    expect(coverageView({ coverage: null, coverage_slides: [], coverage_note: null })).toBeNull();
  });
});
