import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { getProfile } from "@/lib/auth/session";
import type { RehearsalSlide } from "@/lib/rehearsal";
import { Rehearsal } from "./rehearsal";

export const metadata: Metadata = { title: "Rehearse" };

/** Rehearsal (F-20–F-25): setup, then the live run, then the finish screen, on one page. */
export default async function RehearsePage({ params }: PageProps<"/projects/[id]/rehearse">) {
  const { id } = await params;
  const { supabase, userId } = await getProfile();

  const { data: project } = await supabase
    .from("projects")
    .select("id, title, time_limit_s")
    .eq("id", id)
    .maybeSingle();
  if (!project) notFound();

  const { data: deck } = await supabase
    .from("decks")
    .select("id")
    .eq("project_id", id)
    .eq("status", "ready")
    .order("version", { ascending: false })
    .limit(1)
    .maybeSingle();
  // Slides come first; the project page explains how to add them.
  if (!deck) redirect(`/projects/${id}`);

  const [{ data: slideRows }, { data: script }] = await Promise.all([
    supabase
      .from("slides")
      .select("index, title, image_path")
      .eq("deck_id", deck.id)
      .order("index"),
    supabase
      .from("scripts")
      .select("id")
      .eq("project_id", id)
      .eq("deck_id", deck.id)
      .eq("status", "ready")
      .order("version", { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);

  const { data: segments } = script
    ? await supabase
        .from("script_segments")
        .select("slide_index, text, keywords, budget_seconds")
        .eq("script_id", script.id)
    : { data: [] };
  const bySlide = new Map((segments ?? []).map((s) => [s.slide_index, s]));

  const paths = (slideRows ?? []).map((s) => s.image_path).filter((p): p is string => Boolean(p));
  const { data: signed } = paths.length
    ? await supabase.storage.from("slide-images").createSignedUrls(paths, 4 * 3600)
    : { data: [] };
  const urlByPath = new Map((signed ?? []).map((s) => [s.path, s.signedUrl]));

  const slides: RehearsalSlide[] = (slideRows ?? []).map((s) => {
    const seg = bySlide.get(s.index);
    return {
      index: s.index,
      title: s.title,
      imageUrl: s.image_path ? (urlByPath.get(s.image_path) ?? null) : null,
      text: seg?.text ?? "",
      keywords: seg?.keywords ?? [],
      budgetSeconds: seg?.budget_seconds ?? 0,
    };
  });

  return (
    <Rehearsal
      projectId={id}
      userId={userId}
      title={project.title}
      timeLimitS={project.time_limit_s}
      slides={slides}
      hasScript={Boolean(script)}
    />
  );
}
