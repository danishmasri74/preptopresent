"use server";

import { z } from "zod";
import type { ActionResult } from "@/app/projects/actions";
import { requireUser } from "@/lib/auth/session";

/** "Try again" after a failed analysis (F-30). Completed stages are reused by the worker. */
export async function retryAnalysis(sessionId: string): Promise<ActionResult<null>> {
  const parsed = z.uuid().safeParse(sessionId);
  if (!parsed.success) return { ok: false, message: "Something went wrong. Please try again." };
  const { supabase } = await requireUser();
  const { error } = await supabase.rpc("retry_session_analysis", { p_session_id: parsed.data });
  if (error) return { ok: false, message: "We couldn't restart it. Please try again." };
  return { ok: true, data: null };
}
