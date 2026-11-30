import { z } from "zod";

export const MAX_RUBRIC_BYTES = 20 * 1024 * 1024;
export const MAX_PASTE_CHARS = 20_000;
export const MIN_PASTE_CHARS = 20;

/** Accepted rubric files: extension → MIME type (must match the `rubrics` bucket and table). */
export const RUBRIC_FILE_TYPES = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
} as const;

type RubricMime = (typeof RUBRIC_FILE_TYPES)[keyof typeof RUBRIC_FILE_TYPES];
const RUBRIC_MIMES = [...new Set(Object.values(RUBRIC_FILE_TYPES))] as [
  RubricMime,
  ...RubricMime[],
];

export const RUBRIC_ACCEPT = [
  ...RUBRIC_MIMES,
  ".pdf",
  ".docx",
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
].join(",");

/** The file's type and storage extension, or null if we don't accept it. */
export function rubricFileType(file: File): { mime: RubricMime; ext: string } | null {
  const ext = file.name.toLowerCase().split(".").pop() ?? "";
  if (ext in RUBRIC_FILE_TYPES) {
    const mime = RUBRIC_FILE_TYPES[ext as keyof typeof RUBRIC_FILE_TYPES];
    return { mime, ext: ext === "jpeg" ? "jpg" : ext };
  }
  const byMime = Object.entries(RUBRIC_FILE_TYPES).find(([, m]) => m === file.type);
  return byMime ? { mime: byMime[1], ext: byMime[0] === "jpeg" ? "jpg" : byMime[0] } : null;
}

export function rubricBadge(file: File): string {
  return (rubricFileType(file)?.ext ?? "file").toUpperCase();
}

/** Client-side check before uploading (storage and the database enforce it again). */
export function validateRubricFile(file: File | null | undefined): string | null {
  if (!file) return "Choose your rubric or brief.";
  if (!rubricFileType(file)) {
    return "Upload a PDF, Word document (.docx) or photo (JPG, PNG). For other formats, paste the text instead.";
  }
  if (file.size === 0) return "That file is empty.";
  if (file.size > MAX_RUBRIC_BYTES) return "That file is over 20 MB.";
  return null;
}

export const registerRubricSchema = z.object({
  projectId: z.uuid(),
  rubricId: z.uuid(),
  filename: z.string().trim().min(1).max(255),
  size: z.number().int().positive().max(MAX_RUBRIC_BYTES),
  mimeType: z.enum(RUBRIC_MIMES),
  ext: z.enum(["pdf", "docx", "jpg", "png", "webp"]),
});

export const pasteRubricSchema = z.object({
  projectId: z.uuid(),
  text: z
    .string()
    .trim()
    .min(MIN_PASTE_CHARS, "Paste the full rubric or brief (at least a few lines).")
    .max(
      MAX_PASTE_CHARS,
      `That's over ${MAX_PASTE_CHARS.toLocaleString("en")} characters. Paste just the marking part.`,
    ),
});

/** Storage path for an uploaded rubric. Must match the RLS rule "<user>/<project>/...". */
export function rubricPath(userId: string, projectId: string, rubricId: string, ext: string) {
  return `${userId}/${projectId}/rubric-${rubricId}.${ext}`;
}

export type RubricStatus = "uploaded" | "processing" | "parsed" | "confirmed" | "failed";

export type RubricCriterion = {
  id: string;
  position: number;
  name: string;
  weight: number;
  description: string;
};

/** Sum of weights, rounded to avoid floating-point noise (numeric(5,2) in the database). */
export function weightTotal(criteria: Pick<RubricCriterion, "weight">[]): number {
  return Math.round(criteria.reduce((sum, c) => sum + Number(c.weight), 0) * 100) / 100;
}

export function formatWeight(weight: number): string {
  const n = Number(weight);
  return `${Number.isInteger(n) ? n : n.toFixed(1).replace(/\.0$/, "")}%`;
}

export const RUBRIC_ERROR_MESSAGES: Record<string, string> = {
  not_a_rubric:
    "We couldn't find any marking criteria in what you added. Check it's the rubric or brief, then try again.",
  unreadable: "We couldn't open that file. Try saving it again, or paste the text instead.",
  encrypted: "That PDF is password-protected. Save a copy without a password and upload it again.",
  empty: "That file has no content we could read.",
  too_many_pages: "That document is over 20 pages. Upload just the marking rubric.",
  unsupported: "We can't read that file type. Upload a PDF, Word document or photo instead.",
  refused: "We couldn't read this rubric automatically. Try pasting the criteria as text.",
  internal: "Something went wrong on our side while reading your rubric. Please try again.",
};

// ---------------------------------------------------------------------------
// Rubric review (F-15)
// ---------------------------------------------------------------------------

export const MAX_CRITERIA = 20;

export type Coverage = "covered" | "needs_details" | "partial" | "missing" | "not_in_slides";
export type CoverageStatus = "pending" | "running" | "done" | "failed" | null;

export type ReviewCriterion = RubricCriterion & {
  coverage: Coverage | null;
  coverage_slides: number[];
  coverage_note: string | null;
};

/** One editable row. `id` is null for criteria the user added; `key` is a stable React key. */
export type CriterionDraft = {
  key: string;
  id: string | null;
  name: string;
  weight: string;
  description: string;
};

export function toDraft(c: RubricCriterion): CriterionDraft {
  return {
    key: c.id,
    id: c.id,
    name: c.name,
    weight: String(Number(c.weight)),
    description: c.description,
  };
}

/** "20", "20%", " 12.5 " → number; anything else → null. */
export function parseWeight(input: string): number | null {
  const m = input.trim().replace(/%$/, "").trim();
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(m)) return null;
  const n = Number(m);
  return n <= 100 ? n : null;
}

export function draftTotal(drafts: CriterionDraft[]): number {
  return weightTotal(drafts.map((d) => ({ weight: parseWeight(d.weight) ?? 0 })));
}

const criterionInput = z.object({
  id: z.uuid().nullable(),
  name: z
    .string()
    .trim()
    .min(1, "Every criterion needs a name.")
    .max(120, "Keep names under 120 characters."),
  weight: z.number().min(0).max(100).multipleOf(0.01),
  description: z.string().trim().max(2000),
});

export const saveRubricSchema = z
  .object({
    rubricId: z.uuid(),
    criteria: z
      .array(criterionInput)
      .min(1, "Keep at least one criterion.")
      .max(MAX_CRITERIA, `A rubric can have at most ${MAX_CRITERIA} criteria.`),
  })
  .refine((v) => weightTotal(v.criteria) === 100, {
    message: "Weights must add up to 100%.",
    path: ["criteria"],
  });

/** Problems that stop the user confirming, in the order they should fix them. */
export function draftProblems(drafts: CriterionDraft[]): string[] {
  const problems: string[] = [];
  if (drafts.length === 0) problems.push("Keep at least one criterion.");
  if (drafts.some((d) => !d.name.trim())) problems.push("Every criterion needs a name.");
  if (drafts.some((d) => parseWeight(d.weight) === null)) {
    problems.push("Weights must be numbers from 0 to 100.");
  } else if (drafts.length && draftTotal(drafts) !== 100) {
    problems.push(
      `Weights must add up to 100%. They add up to ${formatWeight(draftTotal(drafts))} now.`,
    );
  }
  return problems;
}

/** [2,3] → "slides 2–3", [2,5,6] → "slides 2, 5–6", [4] → "slide 4". */
export function formatSlides(slides: number[]): string {
  const sorted = [...new Set(slides)].sort((a, b) => a - b);
  if (sorted.length === 0) return "";
  const parts: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (const n of [...sorted.slice(1), Number.NaN]) {
    if (n === prev + 1) {
      prev = n;
      continue;
    }
    parts.push(start === prev ? `${start}` : `${start}–${prev}`);
    start = prev = n;
  }
  return `${sorted.length === 1 ? "slide" : "slides"} ${parts.join(", ")}`;
}

export type CoverageView = { tone: "good" | "attention" | "neutral"; text: string };

export function coverageView(
  c: Pick<ReviewCriterion, "coverage" | "coverage_slides" | "coverage_note">,
): CoverageView | null {
  const slides = formatSlides(c.coverage_slides);
  switch (c.coverage) {
    case "covered":
      return { tone: "good", text: slides ? `Well covered · ${slides}` : "Well covered" };
    case "needs_details":
      return {
        tone: "attention",
        text: `Covered once you fill in the details${slides ? ` · ${slides}` : ""}${c.coverage_note ? `. ${c.coverage_note}` : ""}`,
      };
    case "partial":
      return {
        tone: "attention",
        text: `Partly covered${slides ? ` · ${slides}` : ""}${c.coverage_note ? `. ${c.coverage_note}` : ""}`,
      };
    case "missing":
      return {
        tone: "attention",
        text: c.coverage_note
          ? `Not covered by any slide. ${c.coverage_note}`
          : "Not covered by any slide",
      };
    case "not_in_slides":
      return { tone: "neutral", text: "Measured in rehearsals, not in slides" };
    default:
      return null;
  }
}
