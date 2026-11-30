import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { getProfile } from "@/lib/auth/session";
import type { ReviewCriterion } from "@/lib/rubrics";
import type { ScriptSegment, ScriptSummary } from "@/lib/scripts";
import { PrepWorkspace } from "./prep-workspace";

export const metadata: Metadata = { title: "Prep workspace" };

export default async function PrepPage({ params, searchParams }: PageProps<"/projects/[id]/prep">) {
  const { id } = await params;
  const query = await searchParams;
  const slideParam = Number(Array.isArray(query.slide) ? query.slide[0] : query.slide);
  const fix = Array.isArray(query.fix) ? query.fix[0] : query.fix;
  const { supabase } = await getProfile();

  const { data: project } = await supabase
    .from("projects")
    .select("id, title, time_limit_s")
    .eq("id", id)
    .maybeSingle();
  if (!project) notFound();

  // The workspace edits the newest finished draft; anything else is handled on the project page.
  const { data: latest } = await supabase
    .from("scripts")
    .select("id, version, status, error_code, style, tone, model, created_at, deck_id")
    .eq("project_id", id)
    .order("version", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!latest || latest.status !== "ready") redirect(`/projects/${id}`);
  const script = latest as ScriptSummary & { deck_id: string };

  const [{ data: segmentRows }, { data: slideRows }, { data: rubric }] = await Promise.all([
    supabase
      .from("script_segments")
      .select(
        "id, slide_index, text, keywords, est_seconds, budget_seconds, criteria_ids, edit_status, edit_instruction, edit_error, edited_by_user, updated_at",
      )
      .eq("script_id", script.id)
      .order("slide_index"),
    supabase
      .from("slides")
      .select("index, title, image_path")
      .eq("deck_id", script.deck_id)
      .order("index"),
    supabase
      .from("rubrics")
      .select("id, status")
      .eq("project_id", id)
      .in("status", ["parsed", "confirmed"])
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);

  const paths = (slideRows ?? []).map((s) => s.image_path).filter((p): p is string => Boolean(p));
  const { data: signed } = paths.length
    ? await supabase.storage.from("slide-images").createSignedUrls(paths, 3600)
    : { data: [] };
  const urlByPath = new Map((signed ?? []).map((s) => [s.path, s.signedUrl]));

  let criteria: ReviewCriterion[] = [];
  if (rubric) {
    const { data } = await supabase
      .from("rubric_criteria")
      .select("id, position, name, weight, description, coverage, coverage_slides, coverage_note")
      .eq("rubric_id", rubric.id)
      .order("position");
    criteria = (data ?? []) as ReviewCriterion[];
  }

  return (
    <PrepWorkspace
      projectId={id}
      title={project.title}
      timeLimitS={project.time_limit_s}
      script={script}
      segments={(segmentRows ?? []) as ScriptSegment[]}
      slides={(slideRows ?? []).map((s) => ({
        index: s.index,
        title: s.title,
        imageUrl: s.image_path ? (urlByPath.get(s.image_path) ?? null) : null,
      }))}
      criteria={criteria}
      initialSlide={Number.isInteger(slideParam) ? slideParam : 1}
      fixCriterionId={fix && criteria.some((c) => c.id === fix) ? fix : null}
    />
  );
}
