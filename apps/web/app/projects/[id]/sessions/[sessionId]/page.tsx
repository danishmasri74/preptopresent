import type { Metadata } from "next";
import { notFound } from "next/navigation";
import {
  analysisSchema,
  metricSchema,
  overviewSchema,
  parseRows,
  scoreSchema,
} from "@/lib/analysis";
import { getProfile } from "@/lib/auth/session";
import { Processing } from "./processing";

export const metadata: Metadata = { title: "Your rehearsal" };

/**
 * One rehearsal after the run (F-30): staged progress while it's analysed, the post-session
 * check-in, and results as they arrive. The full report (F-32) builds on this page.
 */
export default async function SessionPage({
  params,
  searchParams,
}: PageProps<"/projects/[id]/sessions/[sessionId]">) {
  const { id, sessionId } = await params;
  const { note } = await searchParams;
  const { supabase, userId } = await getProfile();

  const { data: session } = await supabase
    .from("sessions")
    .select("id, project_id, deck_id, status, duration_s, ended_by, type, started_at")
    .eq("id", sessionId)
    .eq("project_id", id)
    .maybeSingle();
  if (!session) notFound();

  const [project, slides, checkins, media, analysis, metrics, scores, feedback] = await Promise.all(
    [
      supabase.from("projects").select("title").eq("id", id).maybeSingle(),
      supabase.from("slides").select("index, title").eq("deck_id", session.deck_id),
      supabase.from("session_checkins").select("phase, confidence").eq("session_id", sessionId),
      supabase
        .from("session_media")
        .select("audio_status")
        .eq("session_id", sessionId)
        .maybeSingle(),
      supabase
        .from("session_analysis")
        .select("status, stages, error_code")
        .eq("session_id", sessionId)
        .maybeSingle(),
      supabase
        .from("metrics")
        .select("key, value, score, quality, slide_index, detail")
        .eq("session_id", sessionId),
      supabase.from("scores").select("category, value, status").eq("session_id", sessionId),
      supabase.from("feedback").select("overview").eq("session_id", sessionId).maybeSingle(),
    ],
  );

  const parsedAnalysis = analysis.data ? analysisSchema.safeParse(analysis.data) : null;
  const overview = feedback.data?.overview
    ? overviewSchema.safeParse(feedback.data.overview)
    : null;
  const checkin = (phase: string) =>
    checkins.data?.find((c) => c.phase === phase)?.confidence ?? null;

  return (
    <Processing
      projectId={id}
      projectTitle={project.data?.title ?? "Your project"}
      sessionId={sessionId}
      userId={userId}
      sessionStatus={session.status}
      durationS={session.duration_s ?? 0}
      endedBy={session.ended_by}
      audioReady={media.data?.audio_status === "ready"}
      analysis={parsedAnalysis?.success ? parsedAnalysis.data : null}
      metrics={parseRows(metricSchema, metrics.data)}
      scores={parseRows(scoreSchema, scores.data)}
      overview={overview?.success ? overview.data : null}
      slideTitles={Object.fromEntries((slides.data ?? []).map((s) => [s.index, s.title ?? ""]))}
      preConfidence={checkin("pre")}
      postConfidence={checkin("post")}
      partialRecording={note === "partial"}
    />
  );
}
