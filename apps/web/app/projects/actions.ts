"use server";

import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth/session";
import { deckPath, newProjectSchema, registerDeckSchema } from "@/lib/projects";
import {
  pasteRubricSchema,
  registerRubricSchema,
  rubricPath,
  saveRubricSchema,
} from "@/lib/rubrics";

export type ActionResult<T> = { ok: true; data: T } | { ok: false; message: string };

const GENERIC = "Something went wrong. Please try again.";

export async function createProject(
  formData: FormData,
): Promise<ActionResult<{ projectId: string; userId: string }>> {
  const parsed = newProjectSchema.safeParse({
    title: formData.get("title"),
    preset: formData.get("preset"),
    time_limit_min: formData.get("time_limit_min"),
    present_on: formData.get("present_on") ?? "",
    audience: formData.get("audience") ?? "",
    qa_enabled: formData.get("qa_enabled") === "yes",
    script_style: formData.get("script_style"),
    tone: formData.get("tone"),
  });
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues[0]?.message ?? "Check the form." };
  }

  const { supabase, userId } = await requireUser();
  const p = parsed.data;
  const { data, error } = await supabase
    .from("projects")
    .insert({
      user_id: userId,
      title: p.title,
      preset: p.preset,
      time_limit_s: p.time_limit_min * 60,
      present_on: p.present_on ?? null,
      audience: p.audience ?? null,
      qa_enabled: p.qa_enabled,
      script_style: p.script_style,
      tone: p.tone,
    })
    .select("id")
    .single();
  if (error || !data) return { ok: false, message: GENERIC };

  revalidatePath("/projects");
  return { ok: true, data: { projectId: data.id, userId } };
}

/**
 * Called after the browser has uploaded the PDF to Storage. Records the deck and queues
 * extraction. RLS + enqueue_job() re-check ownership server-side.
 */
export async function registerDeck(input: {
  projectId: string;
  deckId: string;
  filename: string;
  size: number;
  mimeType: string;
}): Promise<ActionResult<null>> {
  const parsed = registerDeckSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: "That upload looks invalid." };
  const { projectId, deckId, filename, size, mimeType } = parsed.data;

  const { supabase, userId } = await requireUser();

  const { data: latest } = await supabase
    .from("decks")
    .select("version")
    .eq("project_id", projectId)
    .order("version", { ascending: false })
    .limit(1)
    .maybeSingle();

  const { error } = await supabase.from("decks").insert({
    id: deckId,
    user_id: userId,
    project_id: projectId,
    version: (latest?.version ?? 0) + 1,
    source_path: deckPath(userId, projectId, deckId),
    original_filename: filename,
    file_size: size,
    mime_type: mimeType,
  });
  if (error) return { ok: false, message: GENERIC };

  const { error: jobError } = await supabase.rpc("enqueue_job", {
    p_kind: "ingest_deck",
    p_payload: { deck_id: deckId },
  });
  if (jobError) return { ok: false, message: GENERIC };

  revalidatePath(`/projects/${projectId}`);
  return { ok: true, data: null };
}

async function queueRubric(
  supabase: Awaited<ReturnType<typeof requireUser>>["supabase"],
  projectId: string,
  rubricId: string,
): Promise<ActionResult<null>> {
  const { error } = await supabase.rpc("enqueue_job", {
    p_kind: "parse_rubric",
    p_payload: { rubric_id: rubricId },
  });
  if (error) return { ok: false, message: GENERIC };
  revalidatePath(`/projects/${projectId}`);
  return { ok: true, data: null };
}

/**
 * Called after the browser has uploaded a rubric file to Storage (spec F-14). Records it and
 * queues reading. RLS + enqueue_job() re-check ownership server-side.
 */
export async function registerRubric(input: {
  projectId: string;
  rubricId: string;
  filename: string;
  size: number;
  mimeType: string;
  ext: string;
}): Promise<ActionResult<null>> {
  const parsed = registerRubricSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: "That upload looks invalid." };
  const { projectId, rubricId, filename, size, mimeType, ext } = parsed.data;

  const { supabase, userId } = await requireUser();
  const { error } = await supabase.from("rubrics").insert({
    id: rubricId,
    user_id: userId,
    project_id: projectId,
    source_kind: "file",
    source_path: rubricPath(userId, projectId, rubricId, ext),
    original_filename: filename,
    mime_type: mimeType,
    file_size: size,
  });
  if (error) return { ok: false, message: GENERIC };
  return queueRubric(supabase, projectId, rubricId);
}

/** The "paste text" option: stores the text and queues reading. */
export async function pasteRubric(input: {
  projectId: string;
  text: string;
}): Promise<ActionResult<null>> {
  const parsed = pasteRubricSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues[0]?.message ?? "Check the text." };
  }
  const { supabase, userId } = await requireUser();
  const rubricId = crypto.randomUUID();
  const { error } = await supabase.from("rubrics").insert({
    id: rubricId,
    user_id: userId,
    project_id: parsed.data.projectId,
    source_kind: "paste",
    pasted_text: parsed.data.text,
  });
  if (error) return { ok: false, message: GENERIC };
  return queueRubric(supabase, parsed.data.projectId, rubricId);
}

/**
 * Rubric review (F-15): saves the edited criteria and confirms the rubric. The database
 * function replaces the list atomically, re-checks the 100% total and queues a coverage
 * check for new or reworded criteria.
 */
export async function saveRubric(input: {
  projectId: string;
  rubricId: string;
  criteria: { id: string | null; name: string; weight: number; description: string }[];
}): Promise<ActionResult<null>> {
  const parsed = saveRubricSchema.safeParse({ rubricId: input.rubricId, criteria: input.criteria });
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues[0]?.message ?? "Check the criteria." };
  }
  const { supabase } = await requireUser();
  const { error } = await supabase.rpc("save_rubric_criteria", {
    p_rubric_id: parsed.data.rubricId,
    p_criteria: parsed.data.criteria,
    p_confirm: true,
  });
  if (error) {
    return {
      ok: false,
      message: error.message.includes("add up to 100")
        ? "Weights must add up to 100%."
        : "We couldn't save your rubric. Please try again.",
    };
  }
  revalidatePath(`/projects/${input.projectId}`);
  revalidatePath(`/projects/${input.projectId}/rubric`);
  return { ok: true, data: null };
}

/** Runs the slide coverage check again (after a failure). */
export async function recheckCoverage(input: {
  projectId: string;
  rubricId: string;
}): Promise<ActionResult<null>> {
  const { supabase } = await requireUser();
  const { error } = await supabase.rpc("enqueue_job", {
    p_kind: "check_rubric_coverage",
    p_payload: { rubric_id: input.rubricId },
  });
  if (error) return { ok: false, message: GENERIC };
  revalidatePath(`/projects/${input.projectId}/rubric`);
  return { ok: true, data: null };
}
