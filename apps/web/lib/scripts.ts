export type ScriptStatus = "generating" | "ready" | "failed";
export type ScriptStyle = "key_points" | "full";

export type ScriptSummary = {
  id: string;
  version: number;
  status: ScriptStatus;
  error_code: string | null;
  style: ScriptStyle;
  tone: "formal" | "conversational";
  model: string | null;
  created_at: string;
};

export type ScriptSegment = {
  id: string;
  slide_index: number;
  text: string;
  keywords: string[];
  est_seconds: number;
  budget_seconds: number;
  criteria_ids: string[];
  /** Prep workspace (F-17) fields; optional where only the read-only view needs a segment. */
  edit_status?: "pending" | "failed" | null;
  edit_instruction?: EditInstruction | null;
  edit_error?: string | null;
  edited_by_user?: boolean;
  updated_at?: string;
};

export type EditInstruction = "regenerate" | "shorten" | "conversational" | "cover_criterion";

export const EDIT_LABELS: Record<Exclude<EditInstruction, "cover_criterion">, string> = {
  regenerate: "Regenerate",
  shorten: "Shorten",
  conversational: "Make conversational",
};

/** Time budget choices: 15 s to 5 min, plus the current value if it falls between steps. */
export function budgetOptions(current: number): number[] {
  const steps = Array.from({ length: 20 }, (_, i) => (i + 1) * 15);
  return [...new Set([...steps, current])].filter((n) => n >= 0 && n <= 900).sort((a, b) => a - b);
}

/** Why a slide needs attention in the slide list, or null. */
export function attentionReason(
  seg: Pick<ScriptSegment, "text" | "est_seconds" | "budget_seconds">,
): string | null {
  if (seg.est_seconds > seg.budget_seconds + 5) return "runs over its time budget";
  if (placeholders(seg.text).length) return "has details to fill in";
  return null;
}

export const STYLE_LABELS: Record<ScriptStyle, string> = {
  key_points: "Key points",
  full: "Full script",
};

/** 75 → "1:15", 900 → "15:00". */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** A segment as display blocks: key points become list items, a full script paragraphs. */
export function segmentBlocks(text: string): { kind: "points" | "paragraphs"; items: string[] } {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const isPoints = lines.length > 0 && lines.every((l) => /^[-•*]\s+/.test(l));
  return isPoints
    ? { kind: "points", items: lines.map((l) => l.replace(/^[-•*]\s+/, "")) }
    : { kind: "paragraphs", items: lines };
}

/** Square-bracket placeholders the student should fill in, e.g. "[your sample size]". */
export function placeholders(text: string): string[] {
  return [...new Set(text.match(/\[[^\]\n]{2,60}\]/g) ?? [])];
}

export const EDIT_ERROR_MESSAGES: Record<string, string> = {
  refused: "We couldn't rewrite this slide automatically. Edit it by hand, or try again.",
  criterion_missing: "That rubric criterion no longer exists. Review your rubric and try again.",
  empty: "The rewrite came back empty. Please try again.",
  internal: "We couldn't rewrite this slide. Please try again.",
};

export const SCRIPT_ERROR_MESSAGES: Record<string, string> = {
  no_slides: "We couldn't find any slides to write about. Upload your slides again.",
  empty: "The draft came back empty. Please try again.",
  refused: "We couldn't draft a script for these slides automatically. Please try again.",
  internal: "Something went wrong on our side while drafting your script. Please try again.",
};
