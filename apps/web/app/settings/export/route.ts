import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/session";
import { EXPORT_FORMAT_VERSION, EXPORT_LINK_TTL_S, exportFilename } from "@/lib/settings";

/**
 * Data export (spec F-06): everything we hold about the signed-in user as one JSON file.
 * Reads run under the user's session, so row-level security limits them to their own rows.
 * Uploaded files are included as signed download links that expire after 24 hours.
 */
export async function GET() {
  const { supabase, userId, email } = await requireUser();

  const [
    profile,
    consents,
    surveys,
    projects,
    decks,
    slides,
    rubrics,
    criteria,
    scripts,
    segments,
    sessions,
    checkins,
    slideEvents,
  ] = await Promise.all([
    supabase
      .from("profiles")
      .select("display_name, university, field_of_study, goals, onboarded_at, created_at")
      .eq("id", userId)
      .single(),
    supabase
      .from("consents")
      .select("kind, granted, policy_version, created_at")
      .order("created_at"),
    supabase
      .from("confidence_surveys")
      .select("kind, instrument, items, created_at")
      .order("created_at"),
    supabase
      .from("projects")
      .select(
        "id, title, preset, time_limit_s, present_on, audience, qa_enabled, script_style, tone, status, created_at, updated_at",
      )
      .order("created_at"),
    supabase
      .from("decks")
      .select(
        "id, project_id, version, original_filename, file_size, mime_type, page_count, status, source_path, created_at",
      )
      .order("created_at"),
    supabase
      .from("slides")
      .select("deck_id, index, title, body_text, notes, visual_count")
      .order("deck_id")
      .order("index"),
    supabase
      .from("rubrics")
      .select(
        "id, project_id, source_kind, original_filename, mime_type, file_size, source_path, pasted_text, status, weights_suggested, model, prompt_version, created_at",
      )
      .order("created_at"),
    supabase
      .from("rubric_criteria")
      .select("rubric_id, position, name, weight, description, levels")
      .order("rubric_id")
      .order("position"),
    supabase
      .from("scripts")
      .select("id, project_id, version, style, tone, status, model, prompt_version, created_at")
      .order("created_at"),
    supabase
      .from("script_segments")
      .select("script_id, slide_index, text, keywords, est_seconds, budget_seconds")
      .order("script_id")
      .order("slide_index"),
    supabase
      .from("sessions")
      .select(
        "id, project_id, type, slide_from, slide_to, settings, audio_only, time_limit_s, status, duration_s, ended_by, started_at, finished_at",
      )
      .order("started_at"),
    supabase.from("session_checkins").select("session_id, phase, confidence, created_at"),
    supabase
      .from("slide_events")
      .select("session_id, t_ms, slide_index, kind")
      .order("session_id")
      .order("t_ms"),
  ]);

  const failed = [
    profile,
    consents,
    surveys,
    projects,
    decks,
    slides,
    rubrics,
    criteria,
    scripts,
    segments,
    sessions,
    checkins,
    slideEvents,
  ].find((r) => r.error);
  if (failed) {
    return NextResponse.json(
      { error: "We couldn't prepare your data. Please try again." },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }

  const deckRows = decks.data ?? [];
  const signed = deckRows.length
    ? await supabase.storage.from("decks").createSignedUrls(
        deckRows.map((d) => d.source_path),
        EXPORT_LINK_TTL_S,
      )
    : { data: [], error: null };
  const rubricRows = rubrics.data ?? [];
  const rubricPaths = rubricRows.map((r) => r.source_path).filter((p): p is string => Boolean(p));
  const signedRubrics = rubricPaths.length
    ? await supabase.storage.from("rubrics").createSignedUrls(rubricPaths, EXPORT_LINK_TTL_S)
    : { data: [], error: null };
  const linkByPath = new Map(
    [...(signed.data ?? []), ...(signedRubrics.data ?? [])]
      .filter((s) => s.path && s.signedUrl)
      .map((s) => [s.path, s.signedUrl]),
  );

  const now = new Date();
  const body = {
    format_version: EXPORT_FORMAT_VERSION,
    exported_at: now.toISOString(),
    file_links_expire_at: new Date(now.getTime() + EXPORT_LINK_TTL_S * 1000).toISOString(),
    account: { email, ...profile.data },
    consents: consents.data,
    confidence_surveys: surveys.data,
    projects: (projects.data ?? []).map((p) => ({
      ...p,
      decks: deckRows
        .filter((d) => d.project_id === p.id)
        .map((d) => ({
          id: d.id,
          version: d.version,
          original_filename: d.original_filename,
          file_size: d.file_size,
          mime_type: d.mime_type,
          page_count: d.page_count,
          status: d.status,
          created_at: d.created_at,
          download_url: linkByPath.get(d.source_path) ?? null,
          slides: (slides.data ?? [])
            .filter((s) => s.deck_id === d.id)
            .map((s) => ({
              index: s.index,
              title: s.title,
              body_text: s.body_text,
              notes: s.notes,
              visual_count: s.visual_count,
            })),
        })),
      rubrics: rubricRows
        .filter((r) => r.project_id === p.id)
        .map((r) => ({
          id: r.id,
          source_kind: r.source_kind,
          original_filename: r.original_filename,
          mime_type: r.mime_type,
          file_size: r.file_size,
          pasted_text: r.pasted_text,
          status: r.status,
          weights_suggested: r.weights_suggested,
          read_by: r.model,
          prompt_version: r.prompt_version,
          created_at: r.created_at,
          download_url: r.source_path ? (linkByPath.get(r.source_path) ?? null) : null,
          criteria: (criteria.data ?? [])
            .filter((c) => c.rubric_id === r.id)
            .map((c) => ({
              position: c.position,
              name: c.name,
              weight: c.weight,
              description: c.description,
              levels: c.levels,
            })),
        })),
      scripts: (scripts.data ?? [])
        .filter((sc) => sc.project_id === p.id)
        .map((sc) => ({
          id: sc.id,
          version: sc.version,
          style: sc.style,
          tone: sc.tone,
          status: sc.status,
          written_by: sc.model,
          prompt_version: sc.prompt_version,
          created_at: sc.created_at,
          segments: (segments.data ?? [])
            .filter((g) => g.script_id === sc.id)
            .map((g) => ({
              slide: g.slide_index,
              text: g.text,
              keywords: g.keywords,
              est_seconds: g.est_seconds,
              budget_seconds: g.budget_seconds,
            })),
        })),
      rehearsals: (sessions.data ?? [])
        .filter((r) => r.project_id === p.id)
        .map((r) => ({
          id: r.id,
          type: r.type,
          slide_from: r.slide_from,
          slide_to: r.slide_to,
          settings: r.settings,
          audio_only: r.audio_only,
          time_limit_s: r.time_limit_s,
          status: r.status,
          duration_s: r.duration_s,
          ended_by: r.ended_by,
          started_at: r.started_at,
          finished_at: r.finished_at,
          confidence: Object.fromEntries(
            (checkins.data ?? [])
              .filter((c) => c.session_id === r.id)
              .map((c) => [c.phase, c.confidence]),
          ),
          slide_timeline: (slideEvents.data ?? [])
            .filter((e) => e.session_id === r.id)
            .map((e) => ({ t_ms: e.t_ms, slide: e.slide_index, kind: e.kind })),
        })),
    })),
    // Recordings, transcripts and scores are added here as those features ship.
  };

  return new NextResponse(JSON.stringify(body, null, 2), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="${exportFilename(now)}"`,
      "Cache-Control": "no-store",
    },
  });
}
