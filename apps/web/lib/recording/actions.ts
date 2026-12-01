"use server";

import { z } from "zod";
import type { ActionResult } from "@/app/projects/actions";
import { requireUser } from "@/lib/auth/session";
import {
  abortVideoUpload,
  completeVideoUpload,
  createVideoUpload,
  listVideoParts,
  signVideoPart,
  videoSize,
} from "@/lib/r2";
import { GONE, checkParts, completeVideoSchema, sessionIdSchema, signPartSchema } from "./shared";

/**
 * Server side of recording uploads (F-31). Every action reads the session's media row under the
 * user's session first: row-level security returns nothing for someone else's rehearsal, which
 * is the ownership check R2 itself can't do.
 */

type Media = {
  session_id: string;
  video_key: string | null;
  video_upload_id: string | null;
  video_status: string | null;
  audio_status: string;
  sessions: { status: string } | null;
};

const RETRY = "Upload interrupted. We'll keep trying.";

async function loadMedia(sessionId: string) {
  const { supabase } = await requireUser();
  const { data } = await supabase
    .from("session_media")
    .select("session_id, video_key, video_upload_id, video_status, audio_status, sessions(status)")
    .eq("session_id", sessionId)
    .maybeSingle<Media>();
  return { supabase, media: data };
}

/** Signs the PUT for one video part, starting the R2 multipart upload on the first call. */
export async function signPart(
  input: z.input<typeof signPartSchema>,
): Promise<ActionResult<{ url: string }>> {
  const parsed = signPartSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: "invalid part" };
  const { sessionId, partNumber, size } = parsed.data;
  const { supabase, media } = await loadMedia(sessionId);
  if (!media || !media.video_key) return { ok: false, message: GONE };
  if (media.video_status !== "uploading") return { ok: false, message: GONE };
  const status = media.sessions?.status;
  if (status !== "recording" && status !== "recorded" && status !== "analyzing") {
    return { ok: false, message: GONE };
  }

  try {
    let uploadId = media.video_upload_id;
    if (!uploadId) {
      const created = await createVideoUpload(media.video_key);
      const { data, error } = await supabase.rpc("set_video_upload", {
        p_session_id: sessionId,
        p_upload_id: created,
      });
      if (error || !data) {
        await abortVideoUpload(media.video_key, created);
        return { ok: false, message: RETRY };
      }
      uploadId = data as string;
      // Another tab got there first: drop ours and use theirs.
      if (uploadId !== created) await abortVideoUpload(media.video_key, created);
    }
    const url = await signVideoPart(media.video_key, uploadId, partNumber, size);
    return { ok: true, data: { url } };
  } catch (error) {
    console.error("signPart failed", { sessionId, partNumber, error: (error as Error).name });
    return { ok: false, message: RETRY };
  }
}

/**
 * Finishes the video once every part is in: checks the parts R2 has (not what the browser says),
 * completes the multipart upload and marks the video ready. Safe to call again.
 */
export async function completeVideo(
  input: z.input<typeof completeVideoSchema>,
): Promise<ActionResult<{ bytes: number }>> {
  const parsed = completeVideoSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: "invalid request" };
  const { sessionId, parts: expected } = parsed.data;
  const { supabase, media } = await loadMedia(sessionId);
  if (!media || !media.video_key || media.video_status === "deleted") {
    return { ok: false, message: GONE };
  }
  if (media.video_status === "ready") return { ok: true, data: { bytes: 0 } };

  try {
    const key = media.video_key;
    let bytes: number | null = null;
    if (media.video_upload_id) {
      let parts: Awaited<ReturnType<typeof listVideoParts>> | null = null;
      try {
        parts = await listVideoParts(key, media.video_upload_id);
      } catch (error) {
        // Completed by an earlier call whose "ready" update didn't land: the object exists.
        if ((error as { name?: string }).name !== "NoSuchUpload") throw error;
      }
      if (parts) {
        const problem = checkParts(parts, expected);
        if (problem) {
          console.error("completeVideo: parts don't match", { sessionId, problem });
          return { ok: false, message: "parts missing" };
        }
        await completeVideoUpload(key, media.video_upload_id, parts);
      }
    }
    bytes = await videoSize(key);
    if (!bytes) return { ok: false, message: "parts missing" };
    const { error } = await supabase.rpc("mark_video_ready", {
      p_session_id: sessionId,
      p_bytes: bytes,
    });
    if (error) return { ok: false, message: RETRY };
    return { ok: true, data: { bytes } };
  } catch (error) {
    console.error("completeVideo failed", { sessionId, error: (error as Error).name });
    return { ok: false, message: RETRY };
  }
}

/** Confirms the audio file is in Storage (the database checks the stored object itself). */
export async function confirmAudio(sessionId: string): Promise<ActionResult<null>> {
  if (!sessionIdSchema.safeParse(sessionId).success) return { ok: false, message: "invalid" };
  const { supabase } = await requireUser();
  const { error } = await supabase.rpc("confirm_session_audio", { p_session_id: sessionId });
  if (error) {
    return {
      ok: false,
      message: error.message.includes("session not found") ? GONE : RETRY,
    };
  }
  return { ok: true, data: null };
}

/** A talk under a minute is never scored, so nothing of it is kept (local copy, R2, Storage). */
export async function discardMedia(sessionId: string): Promise<ActionResult<null>> {
  if (!sessionIdSchema.safeParse(sessionId).success) return { ok: false, message: "invalid" };
  const { supabase, media } = await loadMedia(sessionId);
  if (!media) return { ok: true, data: null };
  try {
    if (media.video_key && media.video_upload_id) {
      await abortVideoUpload(media.video_key, media.video_upload_id);
    }
  } catch (error) {
    console.error("discardMedia: abort failed", { sessionId, error: (error as Error).name });
    return { ok: false, message: RETRY };
  }
  const { error } = await supabase.rpc("discard_session_media", { p_session_id: sessionId });
  if (error) return { ok: false, message: RETRY };
  return { ok: true, data: null };
}
