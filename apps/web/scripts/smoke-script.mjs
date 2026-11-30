// End-to-end check of script drafting (spec F-16):
// sign in -> project with a deck and a pasted rubric -> request_script -> worker writes one
// segment per slide -> owner can read it, another user can't, and double requests don't
// start two drafts.
//
// Usage (from apps/web, with the worker running; AI_MODE=mock costs nothing):
//   node --env-file=.env.local scripts/smoke-script.mjs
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
const pasted = readFileSync(
  new URL("../../../samples/rubrics/rubric-pasted-text.txt", import.meta.url),
  "utf8",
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

async function waitFor(fn, what) {
  for (let i = 0; i < 45; i++) {
    const value = await fn();
    if (value) return value;
    await sleep(2000);
  }
  throw new Error(`timed out waiting for ${what} (is the worker running?)`);
}

try {
  step("creating two throwaway users");
  const owner = await newUser();
  const other = await newUser();

  const proj = await owner.client
    .from("projects")
    .insert({
      user_id: owner.id,
      title: "Smoke script",
      preset: "class",
      time_limit_s: 180,
      script_style: "full",
      tone: "conversational",
    })
    .select("id")
    .single();
  if (proj.error) throw proj.error;
  const projectId = proj.data.id;

  step("refusing a script before any slides exist");
  const early = await owner.client.rpc("request_script", { p_project_id: projectId });
  if (!early.error) throw new Error("request_script worked without slides");

  step("uploading slides and a pasted rubric");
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
  r = await owner.client.rpc("enqueue_job", {
    p_kind: "ingest_deck",
    p_payload: { deck_id: deckId },
  });
  if (r.error) throw r.error;
  const rubricId = randomUUID();
  r = await owner.client.from("rubrics").insert({
    id: rubricId,
    user_id: owner.id,
    project_id: projectId,
    source_kind: "paste",
    pasted_text: pasted,
  });
  if (r.error) throw r.error;
  r = await owner.client.rpc("enqueue_job", {
    p_kind: "parse_rubric",
    p_payload: { rubric_id: rubricId },
  });
  if (r.error) throw r.error;
  const pages = await waitFor(async () => {
    const { data } = await owner.client
      .from("decks")
      .select("status, page_count")
      .eq("id", deckId)
      .single();
    return data?.status === "ready" && data.page_count;
  }, "the slides");
  await waitFor(async () => {
    const { data } = await owner.client
      .from("rubrics")
      .select("status")
      .eq("id", rubricId)
      .single();
    return data?.status === "parsed";
  }, "the rubric");

  step("blocking another user from drafting a script for this project");
  const sneaky = await other.client.rpc("request_script", { p_project_id: projectId });
  if (!sneaky.error) throw new Error("request_script let another user draft the owner's script");

  step("requesting a script twice: one draft, reused");
  const first = await owner.client.rpc("request_script", { p_project_id: projectId });
  const second = await owner.client.rpc("request_script", { p_project_id: projectId });
  if (first.error || second.error) throw first.error ?? second.error;
  if (first.data !== second.data) throw new Error("a double request started two drafts");
  const scriptId = first.data;

  step("waiting for the worker to write it");
  const script = await waitFor(async () => {
    const { data } = await owner.client
      .from("scripts")
      .select("status, error_code, style, tone, rubric_id, model, prompt_version")
      .eq("id", scriptId)
      .single();
    return data?.status !== "generating" && data;
  }, "the script");
  if (script.status !== "ready") throw new Error(`script ${script.status}: ${script.error_code}`);
  if (
    script.style !== "full" ||
    script.tone !== "conversational" ||
    script.rubric_id !== rubricId
  ) {
    throw new Error("script didn't take the project's settings and rubric");
  }
  const { data: segments, error } = await owner.client
    .from("script_segments")
    .select("slide_index, text, est_seconds, budget_seconds")
    .eq("script_id", scriptId)
    .order("slide_index");
  if (error) throw error;
  if (segments.length !== pages || segments.some((s) => !s.text)) {
    throw new Error(`expected ${pages} written segments, got ${segments.length}`);
  }
  const budget = segments.reduce((sum, s) => sum + s.budget_seconds, 0);
  if (Math.abs(budget - 180) > 5 * pages) throw new Error(`budgets total ${budget}s, not ~180s`);
  console.log(
    `  ${segments.length} segments, ${budget}s budgeted, written by ${script.model} (${script.prompt_version})`,
  );

  step("editing in the prep workspace (F-17): text, budget, validation, ownership");
  const { data: segRows } = await owner.client
    .from("script_segments")
    .select("id, text, est_seconds")
    .eq("script_id", scriptId)
    .order("slide_index");
  const seg = segRows[0];
  const longer = `${seg.text} ${"extra words for timing ".repeat(10)}`.trim();
  const edited = await owner.client.rpc("update_script_segment", {
    p_segment_id: seg.id,
    p_text: longer,
    p_budget_seconds: 45,
  });
  if (edited.error) throw edited.error;
  const wordsNow = longer.split(/\s+/).length;
  if (edited.data !== Math.ceil((wordsNow * 60) / 140)) {
    throw new Error(`full-script estimate ${edited.data}s doesn't match ${wordsNow} words`);
  }
  const badBudget = await owner.client.rpc("update_script_segment", {
    p_segment_id: seg.id,
    p_budget_seconds: 47,
  });
  if (!badBudget.error) throw new Error("update_script_segment accepted a 47 s budget");
  const otherEdit = await other.client.rpc("update_script_segment", {
    p_segment_id: seg.id,
    p_text: "hijacked",
  });
  if (!otherEdit.error) throw new Error("another user edited the owner's script");

  step("asking for an AI rewrite and waiting for the worker");
  const ask = await owner.client.rpc("request_segment_edit", {
    p_segment_id: seg.id,
    p_instruction: "shorten",
  });
  if (ask.error) throw ask.error;
  const locked = await owner.client.rpc("update_script_segment", {
    p_segment_id: seg.id,
    p_text: "typing during a rewrite",
  });
  if (!locked.error) throw new Error("edits were allowed while the slide was being rewritten");
  const otherAsk = await other.client.rpc("request_segment_edit", {
    p_segment_id: seg.id,
    p_instruction: "shorten",
  });
  if (!otherAsk.error) throw new Error("another user requested a rewrite of the owner's script");
  const rewritten = await waitFor(async () => {
    const { data } = await owner.client
      .from("script_segments")
      .select("text, edit_status, budget_seconds")
      .eq("id", seg.id)
      .single();
    return data?.edit_status === null && data;
  }, "the rewrite");
  if (rewritten.text.length >= longer.length) throw new Error("shorten didn't shorten");
  if (rewritten.budget_seconds !== 45) throw new Error("the rewrite changed the user's budget");

  step("checking the other user sees none of it (RLS)");
  const peek = await other.client.from("script_segments").select("id").eq("script_id", scriptId);
  const peekScript = await other.client.from("scripts").select("id").eq("id", scriptId);
  if (peek.data?.length || peekScript.data?.length) {
    throw new Error("RLS leak: other user can see the owner's script");
  }

  console.log("\nScript smoke test passed.");
} catch (err) {
  console.error("\nScript smoke test FAILED:", err.message ?? err);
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
