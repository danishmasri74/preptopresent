import "server-only";

import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListPartsCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { z } from "zod";

/**
 * Cloudflare R2 (rehearsal videos). R2 has no row-level security, so only this server module and
 * the worker hold the keys; callers must check in Postgres that the session belongs to the user
 * before calling anything here.
 */
const r2EnvSchema = z.object({
  R2_ACCOUNT_ID: z.string().regex(/^[0-9a-f]{32}$/, "R2_ACCOUNT_ID must be the 32-character id"),
  R2_ACCESS_KEY_ID: z.string().min(16),
  R2_SECRET_ACCESS_KEY: z.string().min(32),
  R2_BUCKET: z.string().min(3),
});

let cached: { client: S3Client; bucket: string } | null = null;

function r2() {
  if (cached) return cached;
  const parsed = r2EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    throw new Error("Missing or invalid R2 env vars. Fill in the R2_* values in .env.local.");
  }
  const env = parsed.data;
  cached = {
    bucket: env.R2_BUCKET,
    client: new S3Client({
      region: "auto",
      endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
      // R2 doesn't support every checksum the SDK adds by default; send them only when required.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    }),
  };
  return cached;
}

/** Signed part URLs are used straight away; a short life limits a leaked URL. */
const PART_URL_TTL_S = 15 * 60;
/** Playback links (architecture §4). */
export const PLAYBACK_URL_TTL_S = 15 * 60;

export async function createVideoUpload(key: string): Promise<string> {
  const { client, bucket } = r2();
  const out = await client.send(
    new CreateMultipartUploadCommand({ Bucket: bucket, Key: key, ContentType: "video/webm" }),
  );
  if (!out.UploadId) throw new Error("R2 returned no upload id");
  return out.UploadId;
}

/** A presigned PUT for one part. The size is signed, so the browser can't send a bigger body. */
export async function signVideoPart(
  key: string,
  uploadId: string,
  partNumber: number,
  size: number,
): Promise<string> {
  const { client, bucket } = r2();
  return getSignedUrl(
    client,
    new UploadPartCommand({
      Bucket: bucket,
      Key: key,
      UploadId: uploadId,
      PartNumber: partNumber,
      ContentLength: size,
    }),
    { expiresIn: PART_URL_TTL_S, signableHeaders: new Set(["content-length"]) },
  );
}

export type UploadedPart = { partNumber: number; etag: string; size: number };

/** The parts R2 has received, read from R2 itself (the browser's word is never trusted). */
export async function listVideoParts(key: string, uploadId: string): Promise<UploadedPart[]> {
  const { client, bucket } = r2();
  const parts: UploadedPart[] = [];
  let marker: string | undefined;
  do {
    const out = await client.send(
      new ListPartsCommand({
        Bucket: bucket,
        Key: key,
        UploadId: uploadId,
        PartNumberMarker: marker,
      }),
    );
    for (const p of out.Parts ?? []) {
      if (p.PartNumber && p.ETag) {
        parts.push({ partNumber: p.PartNumber, etag: p.ETag, size: p.Size ?? 0 });
      }
    }
    marker = out.IsTruncated ? out.NextPartNumberMarker : undefined;
  } while (marker);
  return parts.sort((a, b) => a.partNumber - b.partNumber);
}

export async function completeVideoUpload(
  key: string,
  uploadId: string,
  parts: UploadedPart[],
): Promise<void> {
  const { client, bucket } = r2();
  await client.send(
    new CompleteMultipartUploadCommand({
      Bucket: bucket,
      Key: key,
      UploadId: uploadId,
      MultipartUpload: { Parts: parts.map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })) },
    }),
  );
}

export async function abortVideoUpload(key: string, uploadId: string): Promise<void> {
  const { client, bucket } = r2();
  try {
    await client.send(
      new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }),
    );
  } catch (error) {
    // Already completed or aborted: nothing left to clean up.
    if ((error as { name?: string }).name !== "NoSuchUpload") throw error;
  }
}

/** Size of a finished video, or null if it isn't there. */
export async function videoSize(key: string): Promise<number | null> {
  const { client, bucket } = r2();
  try {
    const out = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return out.ContentLength ?? null;
  } catch (error) {
    const name = (error as { name?: string }).name;
    if (name === "NotFound" || name === "NoSuchKey") return null;
    throw error;
  }
}

/** Short-lived playback link (replay and comparison, F-33/F-41). */
export async function signVideoPlayback(key: string): Promise<string> {
  const { client, bucket } = r2();
  return getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key: key }), {
    expiresIn: PLAYBACK_URL_TTL_S,
  });
}
