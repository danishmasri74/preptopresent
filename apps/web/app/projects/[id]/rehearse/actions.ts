"use server";

import { z } from "zod";
import { requireUser } from "@/lib/auth/session";
import { finishSessionSchema, startSessionSchema } from "@/lib/rehearsal";
import type { ActionResult } from "@/app/projects/actions";

const GENERIC = "Something went wrong. Please try again.";

/** Setup → live (F-20/21): creates the session and stores the pre-session confidence. */
export async function startSession(
  input: z.input<typeof startSessionSchema>,
): Promise<ActionResult<{ sessionId: string }>> {
  const parsed = startSessionSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues[0]?.message ?? GENERIC };
  }
  const v = parsed.data;
  const { supabase } = await requireUser();
  const { data, error } = await supabase.rpc("start_session", {
    p_project_id: v.projectId,
    p_type: v.type,
    p_slide_from: v.type === "range" ? v.slideFrom : null,
    p_slide_to: v.type === "range" ? v.slideTo : null,
    p_settings: { script: v.script, show_camera: v.showCamera, save_video: v.saveVideo },
    p_audio_only: v.audioOnly,
    p_confidence: v.confidence,
  });
  if (error || !data) {
    return {
      ok: false,
      message: error?.message.includes("slides are not ready")
        ? "Your slides need to finish processing before you can rehearse."
        : "We couldn't start your rehearsal. Please try again.",
    };
  }
  return { ok: true, data: { sessionId: data as string } };
}

/** Live → done (F-24/25): stores the slide timeline and speaking time. Safe to retry. */
export async function finishSession(
  input: z.input<typeof finishSessionSchema>,
): Promise<ActionResult<{ status: string }>> {
  const parsed = finishSessionSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: GENERIC };
  const v = parsed.data;
  const { supabase } = await requireUser();
  const { data, error } = await supabase.rpc("finish_session", {
    p_session_id: v.sessionId,
    p_duration_ms: v.durationMs,
    p_ended_by: v.endedBy,
    p_events: v.events,
  });
  if (error || !data) {
    return {
      ok: false,
      message: "We couldn't save this rehearsal. Check your connection and try again.",
    };
  }
  return { ok: true, data: { status: data as string } };
}

/** Post-session confidence (shown on the finish screen). */
export async function recordCheckin(input: {
  sessionId: string;
  confidence: number;
}): Promise<ActionResult<null>> {
  const parsed = z
    .object({ sessionId: z.uuid(), confidence: z.number().int().min(1).max(5) })
    .safeParse(input);
  if (!parsed.success) return { ok: false, message: GENERIC };
  const { supabase } = await requireUser();
  const { error } = await supabase.rpc("record_checkin", {
    p_session_id: parsed.data.sessionId,
    p_phase: "post",
    p_confidence: parsed.data.confidence,
  });
  if (error) return { ok: false, message: "We couldn't save that. Please try again." };
  return { ok: true, data: null };
}
