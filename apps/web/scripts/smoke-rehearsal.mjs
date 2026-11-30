// End-to-end check of rehearsal sessions (spec F-20–F-25) against the dev database:
// start_session validates the project, slides and range and stores the pre check-in;
// finish_session stores the timeline once (retries do nothing) and marks short talks;
// another user can neither start, finish nor read the owner's rehearsals (RLS).
//
// Usage (from apps/web, with the worker running so the slides get read):
//   node --env-file=.env.local scripts/smoke-rehearsal.mjs
// Uses services/worker/tests/fixtures/sample-deck.pdf (3 slides). Cleans up after itself.

import { readFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
const secretKey = process.env.SUPABASE_SECRET_KEY;
if (!url || !publishableKey || !secretKey) {
  console.error("Missing env vars. Fill in apps/web/.env.local.");
  process.exit(1);
}

const pdf = readFileSync(
  new URL("../../../services/worker/tests/fixtures/sample-deck.pdf", import.meta.url),
);
const opts = { auth: { persistSession: false, autoRefreshToken: false } };
const admin = createClient(url, secretKey, opts);
const created = [];
const step = (m) => console.log(`- ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function newUser() {
  const email = `smoke-${randomUUID()}@example.com`;
  const password = randomBytes(24).toString("base64url");
  const r = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (r.error) throw r.error;
  created.push(r.data.user.id);
  const client = createClient(url, publishableKey, opts);
  const s = await client.auth.signInWithPassword({ email, password });
  if (s.error) throw s.error;
  return { client, id: r.data.user.id };
}

const start = (client, projectId, over = {}) =>
  client.rpc("start_session", {
    p_project_id: projectId,
    p_type: "full",
    p_slide_from: null,
    p_slide_to: null,
    p_settings: { script: "keywords", show_camera: false, unknown: "dropped" },
    p_audio_only: false,
    p_confidence: 3,
    ...over,
  });

try {
  step("creating two throwaway users and a project");
  const owner = await newUser();
  const other = await newUser();
  const proj = await owner.client
    .from("projects")
    .insert({
      user_id: owner.id,
      title: "Smoke rehearsal",
      preset: "class",
      time_limit_s: 180,
      script_style: "full",
      tone: "formal",
    })
    .select("id")
    .single();
  if (proj.error) throw proj.error;
  const projectId = proj.data.id;

  step("refusing to start before slides are ready");
  if (!(await start(owner.client, projectId)).error) throw new Error("started without slides");

  step("uploading slides and waiting for the worker");
  const deckId = randomUUID();
  const deckPath = `${owner.id}/${projectId}/${deckId}.pdf`;
  let r = await owner.client.storage
    .from("decks")
    .upload(deckPath, pdf, { contentType: "application/pdf" });
  if (r.error) throw r.error;
  r = await owner.client.from("decks").insert({
    id: deckId,
    user_id: owner.id,
    project_id: projectId,
    source_path: deckPath,
    original_filename: "sample-deck.pdf",
    file_size: pdf.length,
    mime_type: "application/pdf",
  });
  if (r.error) throw r.error;
  await owner.client.rpc("enqueue_job", { p_kind: "ingest_deck", p_payload: { deck_id: deckId } });
  for (let i = 0; ; i++) {
    const { data } = await owner.client.from("decks").select("status").eq("id", deckId).single();
    if (data?.status === "ready") break;
    if (i > 45) throw new Error("timed out waiting for the slides (is the worker running?)");
    await sleep(2000);
  }

  step("validating type, range and confidence");
  const bad = [
    { p_type: "qa" },
    { p_type: "range", p_slide_from: 2, p_slide_to: 9 },
    { p_type: "range", p_slide_from: 3, p_slide_to: 2 },
    { p_confidence: 0 },
  ];
  for (const over of bad) {
    if (!(await start(owner.client, projectId, over)).error) {
      throw new Error(`start_session accepted ${JSON.stringify(over)}`);
    }
  }

  step("blocking another user from starting a rehearsal on the owner's project");
  if (!(await start(other.client, projectId)).error) throw new Error("another user started one");

  step("starting a range rehearsal");
  const started = await start(owner.client, projectId, {
    p_type: "range",
    p_slide_from: 2,
    p_slide_to: 3,
  });
  if (started.error) throw started.error;
  const sessionId = started.data;
  const { data: session } = await owner.client
    .from("sessions")
    .select("status, type, slide_from, slide_to, settings, time_limit_s")
    .eq("id", sessionId)
    .single();
  if (
    session.status !== "recording" ||
    session.slide_from !== 2 ||
    session.time_limit_s !== 180 ||
    "unknown" in session.settings ||
    session.settings.save_video !== true
  ) {
    throw new Error(`unexpected session ${JSON.stringify(session)}`);
  }

  step("blocking another user from finishing or checking in on it");
  const events = [
    { t_ms: 0, slide: 2, kind: "enter" },
    { t_ms: 40_000, slide: 2, kind: "pause" },
    { t_ms: 40_000, slide: 2, kind: "resume" },
    { t_ms: 50_000, slide: 3, kind: "enter" },
    { t_ms: 60_000, slide: 99, kind: "enter" }, // not in the deck: dropped
  ];
  const finishArgs = {
    p_session_id: sessionId,
    p_duration_ms: 95_000,
    p_ended_by: "user",
    p_events: events,
  };
  if (!(await other.client.rpc("finish_session", finishArgs)).error) {
    throw new Error("another user finished the owner's rehearsal");
  }
  const sneakyCheckin = await other.client.rpc("record_checkin", {
    p_session_id: sessionId,
    p_phase: "post",
    p_confidence: 5,
  });
  if (!sneakyCheckin.error) throw new Error("another user checked in on the owner's rehearsal");

  step("finishing: timeline stored once, retries do nothing");
  const finished = await owner.client.rpc("finish_session", finishArgs);
  if (finished.error || finished.data !== "recorded")
    throw finished.error ?? new Error(finished.data);
  const again = await owner.client.rpc("finish_session", finishArgs);
  if (again.data !== "recorded") throw new Error("a retried finish changed the status");
  const { data: stored } = await owner.client
    .from("slide_events")
    .select("t_ms, slide_index, kind")
    .eq("session_id", sessionId);
  if (stored.length !== 4) throw new Error(`expected 4 stored events, got ${stored.length}`);
  const { data: done } = await owner.client
    .from("sessions")
    .select("duration_s, ended_by, finished_at")
    .eq("id", sessionId)
    .single();
  if (done.duration_s !== 95 || done.ended_by !== "user" || !done.finished_at) {
    throw new Error(`unexpected finish ${JSON.stringify(done)}`);
  }

  step("post check-in, updated on a second answer");
  for (const confidence of [2, 4]) {
    const c = await owner.client.rpc("record_checkin", {
      p_session_id: sessionId,
      p_phase: "post",
      p_confidence: confidence,
    });
    if (c.error) throw c.error;
  }
  const { data: checkins } = await owner.client
    .from("session_checkins")
    .select("phase, confidence")
    .eq("session_id", sessionId)
    .order("phase");
  if (
    JSON.stringify(checkins) !==
    JSON.stringify([
      { phase: "post", confidence: 4 },
      { phase: "pre", confidence: 3 },
    ])
  ) {
    throw new Error(`unexpected check-ins ${JSON.stringify(checkins)}`);
  }

  step("a talk under a minute is kept as too_short");
  const short = await start(owner.client, projectId);
  const shortDone = await owner.client.rpc("finish_session", {
    p_session_id: short.data,
    p_duration_ms: 30_000,
    p_ended_by: "user",
    p_events: [{ t_ms: 0, slide: 1, kind: "enter" }],
  });
  if (shortDone.data !== "too_short") throw new Error(`short talk was ${shortDone.data}`);

  step("checking the other user sees none of it (RLS)");
  for (const table of ["sessions", "session_checkins", "slide_events"]) {
    const column = table === "sessions" ? "id" : "session_id";
    const peek = await other.client.from(table).select(column).eq(column, sessionId);
    if (peek.data?.length) throw new Error(`RLS leak on ${table}`);
  }

  console.log("\nRehearsal smoke test passed.");
} catch (err) {
  console.error("\nRehearsal smoke test FAILED:", err.message ?? err);
  process.exitCode = 1;
} finally {
  for (const id of created) {
    for (const bucket of ["decks", "slide-images"]) {
      const top = await admin.storage.from(bucket).list(id, { limit: 100 });
      for (const project of top.data ?? []) {
        const level = await admin.storage
          .from(bucket)
          .list(`${id}/${project.name}`, { limit: 1000 });
        for (const entry of level.data ?? []) {
          const path = `${id}/${project.name}/${entry.name}`;
          if (entry.id) await admin.storage.from(bucket).remove([path]);
          else {
            const inner = await admin.storage.from(bucket).list(path, { limit: 1000 });
            const files = (inner.data ?? []).map((f) => `${path}/${f.name}`);
            if (files.length) await admin.storage.from(bucket).remove(files);
          }
        }
      }
    }
    await admin.auth.admin.deleteUser(id);
  }
}
