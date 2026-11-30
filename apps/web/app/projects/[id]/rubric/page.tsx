import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getProfile } from "@/lib/auth/session";
import type { CoverageStatus, ReviewCriterion } from "@/lib/rubrics";
import { RubricReview } from "./rubric-review";

export const metadata: Metadata = { title: "Check your rubric" };

export default async function RubricReviewPage({ params }: PageProps<"/projects/[id]/rubric">) {
  const { id } = await params;
  const { supabase } = await getProfile();

  const { data: project } = await supabase
    .from("projects")
    .select("id, title")
    .eq("id", id)
    .maybeSingle();
  if (!project) notFound();

  const { data: rubric } = await supabase
    .from("rubrics")
    .select("id, status, source_kind, original_filename, model, coverage_status")
    .eq("project_id", id)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  // Nothing to review until a rubric has been read; the project page handles the other states.
  if (!rubric || (rubric.status !== "parsed" && rubric.status !== "confirmed")) {
    redirect(`/projects/${id}`);
  }

  const [{ data: criteria, error }, { data: deck }, { data: script }] = await Promise.all([
    supabase
      .from("rubric_criteria")
      .select("id, position, name, weight, description, coverage, coverage_slides, coverage_note")
      .eq("rubric_id", rubric.id)
      .order("position"),
    supabase
      .from("decks")
      .select("id")
      .eq("project_id", id)
      .eq("status", "ready")
      .limit(1)
      .maybeSingle(),
    supabase
      .from("scripts")
      .select("status")
      .eq("project_id", id)
      .order("version", { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);

  return (
    <div className="flex min-h-full flex-1 flex-col">
      <header className="flex items-center gap-4 border-b border-border px-7 py-3">
        <Link
          href={`/projects/${id}`}
          className="inline-flex min-h-11 items-center gap-2 font-semibold text-primary"
        >
          <span aria-hidden="true">←</span>
          {project.title}
        </Link>
      </header>
      <main className="flex-1 px-10 pt-10 pb-14">
        <div className="mx-auto max-w-[760px]">
          {error ? (
            <p
              role="alert"
              className="rounded-xl bg-attention-soft px-4 py-3 text-attention-foreground"
            >
              We couldn&apos;t load your rubric. Please refresh the page.
            </p>
          ) : (
            <RubricReview
              projectId={id}
              rubricId={rubric.id}
              source={
                rubric.source_kind === "paste"
                  ? "the text you pasted"
                  : (rubric.original_filename ?? "your file")
              }
              criteria={(criteria ?? []) as ReviewCriterion[]}
              coverageStatus={rubric.coverage_status as CoverageStatus}
              hasSlides={Boolean(deck)}
              confirmed={rubric.status === "confirmed"}
              testMode={rubric.model === "mock"}
              hasScript={script?.status === "ready"}
            />
          )}
        </div>
      </main>
    </div>
  );
}
