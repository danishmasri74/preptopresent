import { z } from "zod";

/**
 * Recording and upload rules shared by the browser and the server (F-31, architecture §5.2).
 *
 * Video goes to R2 as an S3 multipart upload. R2 needs every part except the last to be the same
 * size and at least 5 MiB, so the recorded bytes are cut into exact 5 MiB parts (about 40 s of
 * 1 Mbps video) regardless of where the 5-second recorder chunks fall.
 */
export const PART_SIZE = 5 * 1024 * 1024;
/** 60 × 5 MiB = 300 MiB: well above a 15-minute 720p recording (~110 MB). */
export const MAX_VIDEO_PARTS = 60;
/** MediaRecorder delivers a chunk this often; each is written to IndexedDB straight away. */
export const CHUNK_MS = 5000;

export const AUDIO_BITS_PER_SECOND = 32_000;
export const VIDEO_BITS_PER_SECOND = 1_000_000;

/** First supported type wins. Firefox records VP8 where VP9 isn't available. */
export const AUDIO_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"];
export const VIDEO_TYPES = [
  "video/webm;codecs=vp9,opus",
  "video/webm;codecs=vp8,opus",
  "video/webm",
];

export function pickMimeType(
  candidates: string[],
  isSupported: (type: string) => boolean,
): string | null {
  return candidates.find((t) => isSupported(t)) ?? null;
}

/** Storage content type for an audio recording (codec parameters dropped). */
export function audioContentType(mimeType: string): "audio/webm" | "audio/ogg" {
  return mimeType.startsWith("audio/ogg") ? "audio/ogg" : "audio/webm";
}

/** Same path the database trigger stores in session_media.audio_path. */
export function audioPath(userId: string, sessionId: string): string {
  return `${userId}/${sessionId}/audio.webm`;
}

/**
 * How many full parts can be cut from `pendingBytes`, and how many bytes stay behind for later.
 * The last part of a recording is whatever remains when it stops (it may be smaller).
 */
export function fullParts(pendingBytes: number): { parts: number; remainder: number } {
  const parts = Math.floor(pendingBytes / PART_SIZE);
  return { parts, remainder: pendingBytes - parts * PART_SIZE };
}

/**
 * Checks the parts R2 reports before completing: numbered 1..n with no gaps, every part except
 * the last exactly PART_SIZE, and the last no bigger. Returns an error message or null.
 */
export function checkParts(
  parts: { partNumber: number; size: number }[],
  expected: number,
): string | null {
  if (expected < 1 || expected > MAX_VIDEO_PARTS) return "unexpected part count";
  if (parts.length !== expected) return `expected ${expected} parts, R2 has ${parts.length}`;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p.partNumber !== i + 1) return `part ${i + 1} is missing`;
    const last = i === parts.length - 1;
    if (last ? p.size < 1 || p.size > PART_SIZE : p.size !== PART_SIZE) {
      return `part ${p.partNumber} has the wrong size`;
    }
  }
  return null;
}

export const sessionIdSchema = z.uuid();

export const signPartSchema = z.object({
  sessionId: z.uuid(),
  partNumber: z.number().int().min(1).max(MAX_VIDEO_PARTS),
  size: z.number().int().min(1).max(PART_SIZE),
});

export const completeVideoSchema = z.object({
  sessionId: z.uuid(),
  parts: z.number().int().min(1).max(MAX_VIDEO_PARTS),
});

/** Action message meaning the server no longer wants this upload (deleted, discarded, not yours). */
export const GONE = "gone";
