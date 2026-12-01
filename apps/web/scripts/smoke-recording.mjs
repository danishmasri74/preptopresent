// End-to-end check of rehearsal recording storage (spec F-31) against the dev database and R2:
// every new session gets a media row with server-chosen paths; audio is confirmed against the
// stored object only after the talk is finished; the R2 multipart flow the server uses (signed
// part URLs with a fixed size, list, complete, playback link) works with the real bucket; short
// talks are discarded; another user can't read, upload into or change the owner's media (RLS).
//
// Usage (from apps/web; no worker needed):
//   node --env-file=.env.local scripts/smoke-recording.mjs
// Creates throwaway users, a ~5 MB test video in R2 and a tiny audio file. Cleans up after itself.

import { randomBytes, randomUUID } from "node:crypto";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListPartsCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createClient } from "@supabase/supabase-js";

const env = process.env;
const url = env.NEXT_PUBLIC_SUPABASE_URL;
const publishableKey = env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
const secretKey = env.SUPABASE_SECRET_KEY;
if (!url || !publishableKey || !secretKey || !env.R2_ACCOUNT_ID || !env.R2_BUCKET) {
  console.error("Missing env vars. Fill in apps/web/.env.local (Supabase and R2_*).");
  process.exit(1);
}

const PART_SIZE = 5 * 1024 * 1024; // must match lib/recording/shared.ts
const bucket = env.R2_BUCKET;
const s3 = new S3Client({
  region: "auto",
  endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
  requestChecksumCalculation: "WHEN_REQUIRED",
  responseChecksumValidation: "WHEN_REQUIRED",
});

const opts = { auth: { persistSession: false, autoRefreshToken: false } };
const admin = createClient(url, secretKey, opts);
const created = [];
const r2Keys = [];
const step = (m) => console.log(`- ${m}`);
const must = (r, what) => {
  if (r.error) throw new Error(`${what}: ${r.error.message}`);
  return r.data;
};
const refuses = async (promise, what) => {
  const r = await promise;
  if (!r.error) throw new Error(`expected refusal: ${what}`);
};

async function newUser() {
  const email = `smoke-${randomUUID()}@example.com`;
  const password = randomBytes(24).toString("base64url");
  const r = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (r.error) throw r.error;
  created.push(r.data.user.id);
  const client = createClient(url, publishableKey, opts);
  must(await client.auth.signInWithPassword({ email, password }), "sign in");
  return { client, id: r.data.user.id };
}

const start = (client, projectId, over = {}) =>
  client.rpc("start_session", {
    p_project_id: projectId,
    p_type: "full",
    p_slide_from: null,
    p_slide_to: null,
    p_settings: { script: "hidden", show_camera: false, save_video: true },
    p_audio_only: false,
    p_confidence: 3,
    ...over,
  });
const finish = (client, sessionId, ms) =>
  client.rpc("finish_session", {
    p_session_id: sessionId,
    p_duration_ms: ms,
    p_ended_by: "user",
    p_events: [{ t_ms: 0, slide: 1, kind: "enter" }],
  });
const media = async (client, sessionId) =>
  must(
    await client.from("session_media").select("*").eq("session_id", sessionId).maybeSingle(),
    "read media",
  );

try {
  step("creating two throwaway users and a project with ready slides");
  const owner = await newUser();
  const other = await newUser();
  const projectId = must(
    await owner.client
      .from("projects")
      .insert({
        user_id: owner.id,
        title: "Smoke recording",
        preset: "class",
        time_limit_s: 180,
        script_style: "full",
        tone: "formal",
      })
      .select("id")
      .single(),
    "project",
  ).id;
  // The slides themselves don't matter here; mark a deck ready directly (no worker needed).
  must(
    await admin.from("decks").insert({
      user_id: owner.id,
      project_id: projectId,
      source_path: `${owner.id}/${projectId}/none.pdf`,
      original_filename: "none.pdf",
      file_size: 1,
      mime_type: "application/pdf",
      page_count: 3,
      status: "ready",
    }),
    "deck",
  );

  step("creating the media row with server-chosen paths");
  const sessionId = must(await start(owner.client, projectId), "start");
  const m = await media(owner.client, sessionId);
  if (
    m.audio_path !== `${owner.id}/${sessionId}/audio.webm` ||
    m.video_key !== `${owner.id}/${sessionId}.webm` ||
    m.video_status !== "uploading" ||
    m.audio_status !== "uploading"
  ) {
    throw new Error(`unexpected media row ${JSON.stringify(m)}`);
  }
  const audioOnly = must(await start(owner.client, projectId, { p_audio_only: true }), "start");
  const mAudio = await media(owner.client, audioOnly);
  if (mAudio.video_key !== null || mAudio.video_status !== null) {
    throw new Error("audio-only session got a video key");
  }
  const noVideo = must(
    await start(owner.client, projectId, {
      p_settings: { script: "hidden", show_camera: false, save_video: false },
    }),
    "start",
  );
  if ((await media(owner.client, noVideo)).video_key !== null) {
    throw new Error("video turned off but a video key was set");
  }

  step("keeping another user out of the owner's media");
  if ((await media(other.client, sessionId)) !== null) throw new Error("other user read media");
  await refuses(
    other.client.storage
      .from("recordings")
      .upload(m.audio_path, new Blob([new Uint8Array(10)]), { contentType: "audio/webm" }),
    "other user uploading into the owner's folder",
  );
  await refuses(
    other.client.rpc("set_video_upload", { p_session_id: sessionId, p_upload_id: "x" }),
    "other user setting the upload id",
  );
  await refuses(
    other.client.rpc("confirm_session_audio", { p_session_id: sessionId }),
    "other user confirming audio",
  );

  step("uploading video parts to R2 through signed URLs");
  const key = m.video_key;
  const uploadId = (
    await s3.send(
      new CreateMultipartUploadCommand({ Bucket: bucket, Key: key, ContentType: "video/webm" }),
    )
  ).UploadId;
  r2Keys.push({ key, uploadId });
  const saved = must(
    await owner.client.rpc("set_video_upload", { p_session_id: sessionId, p_upload_id: uploadId }),
    "set upload",
  );
  const second = must(
    await owner.client.rpc("set_video_upload", {
      p_session_id: sessionId,
      p_upload_id: "a-later-tab",
    }),
    "set upload again",
  );
  if (saved !== uploadId || second !== uploadId) throw new Error("upload id was replaced");

  const sign = (partNumber, size) =>
    getSignedUrl(
      s3,
      new UploadPartCommand({
        Bucket: bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
        ContentLength: size,
      }),
      { expiresIn: 900, signableHeaders: new Set(["content-length"]) },
    );
  const part1 = randomBytes(PART_SIZE);
  const part2 = randomBytes(1234);
  // A body bigger than the signed size is refused.
  const tooBig = await fetch(await sign(2, 100), { method: "PUT", body: part2 });
  if (tooBig.ok) throw new Error("R2 accepted a part bigger than its signed size");
  for (const [n, body] of [
    [1, part1],
    [2, part2],
  ]) {
    const res = await fetch(await sign(n, body.length), { method: "PUT", body });
    if (!res.ok) throw new Error(`part ${n} upload failed: ${res.status} ${await res.text()}`);
  }

  step("refusing audio before the talk is finished");
  await refuses(
    owner.client.rpc("confirm_session_audio", { p_session_id: sessionId }),
    "audio confirmed while recording",
  );

  step("finishing the talk, then confirming audio against the stored file");
  if (must(await finish(owner.client, sessionId, 90_000), "finish") !== "recorded") {
    throw new Error("expected recorded");
  }
  await refuses(
    owner.client.rpc("confirm_session_audio", { p_session_id: sessionId }),
    "audio confirmed before it was uploaded",
  );
  const audio = randomBytes(4096);
  must(
    await owner.client.storage
      .from("recordings")
      .upload(m.audio_path, audio, { contentType: "audio/webm", upsert: true }),
    "audio upload",
  );
  // A retried upload overwrites the same path.
  must(
    await owner.client.storage
      .from("recordings")
      .upload(m.audio_path, audio, { contentType: "audio/webm", upsert: true }),
    "audio re-upload",
  );
  if (
    must(
      await owner.client.rpc("confirm_session_audio", { p_session_id: sessionId }),
      "confirm",
    ) !== "ready"
  ) {
    throw new Error("audio not ready");
  }
  const afterAudio = await media(owner.client, sessionId);
  if (afterAudio.audio_status !== "ready" || Number(afterAudio.audio_bytes) !== audio.length) {
    throw new Error(`audio size not recorded ${JSON.stringify(afterAudio)}`);
  }

  step("completing the video from the parts R2 reports");
  const parts = (
    await s3.send(new ListPartsCommand({ Bucket: bucket, Key: key, UploadId: uploadId }))
  ).Parts;
  if (parts.length !== 2 || parts[0].Size !== PART_SIZE || parts[1].Size !== part2.length) {
    throw new Error(`unexpected parts ${JSON.stringify(parts.map((p) => p.Size))}`);
  }
  await s3.send(
    new CompleteMultipartUploadCommand({
      Bucket: bucket,
      Key: key,
      UploadId: uploadId,
      MultipartUpload: { Parts: parts.map((p) => ({ PartNumber: p.PartNumber, ETag: p.ETag })) },
    }),
  );
  const size = (await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))).ContentLength;
  if (size !== PART_SIZE + part2.length) throw new Error(`video is ${size} bytes`);
  must(
    await owner.client.rpc("mark_video_ready", { p_session_id: sessionId, p_bytes: size }),
    "mark ready",
  );
  const ready = await media(owner.client, sessionId);
  if (ready.video_status !== "ready" || ready.video_upload_id !== null) {
    throw new Error("video not marked ready");
  }

  step("playing the video back through a short-lived link");
  const playback = await getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: key }), {
    expiresIn: 900,
  });
  const res = await fetch(playback, { headers: { Range: "bytes=0-15" } });
  const head = Buffer.from(await res.arrayBuffer());
  if (!res.ok || !head.equals(part1.subarray(0, 16))) throw new Error("playback bytes differ");

  step("discarding a talk under a minute, and only such talks");
  const short = must(await start(owner.client, projectId), "start");
  must(await finish(owner.client, short, 20_000), "finish short");
  must(await owner.client.rpc("discard_session_media", { p_session_id: short }), "discard");
  const gone = await media(owner.client, short);
  if (gone.audio_status !== "deleted" || gone.video_status !== "deleted") {
    throw new Error("short talk media not discarded");
  }
  await refuses(
    owner.client.rpc("discard_session_media", { p_session_id: sessionId }),
    "discarding a scored talk",
  );

  console.log("\nRecording smoke test passed.");
} catch (err) {
  console.error("\nRecording smoke test FAILED:", err.message ?? err);
  process.exitCode = 1;
} finally {
  for (const { key, uploadId } of r2Keys) {
    await s3
      .send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }))
      .catch(() => {});
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })).catch(() => {});
  }
  for (const id of created) {
    const sessions = await admin.storage.from("recordings").list(id, { limit: 100 });
    for (const s of sessions.data ?? []) {
      const files = await admin.storage.from("recordings").list(`${id}/${s.name}`);
      const paths = (files.data ?? []).map((f) => `${id}/${s.name}/${f.name}`);
      if (paths.length) await admin.storage.from("recordings").remove(paths);
    }
    await admin.auth.admin.deleteUser(id);
  }
}
