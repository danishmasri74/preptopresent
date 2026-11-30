"use client";

import { useState } from "react";
import { type RehearsalSlide, sessionSlides } from "@/lib/rehearsal";
import { finishSession, startSession } from "./actions";
import { Blocked } from "./blocked";
import { Finished } from "./finished";
import { Live, type LiveResult } from "./live";
import { Setup, type SetupChoice } from "./setup";
import { useMedia } from "./use-media";

type Props = {
  projectId: string;
  title: string;
  timeLimitS: number;
  slides: RehearsalSlide[];
  hasScript: boolean;
};

type Stage =
  | { kind: "setup" }
  | {
      kind: "live";
      sessionId: string;
      choice: SetupChoice;
      slides: RehearsalSlide[];
      audioOnly: boolean;
    }
  | {
      kind: "saving";
      sessionId: string;
      choice: SetupChoice;
      slides: RehearsalSlide[];
      result: LiveResult;
      error: string | null;
    }
  | {
      kind: "done";
      sessionId: string;
      choice: SetupChoice;
      slides: RehearsalSlide[];
      result: LiveResult;
      status: string;
    };

/** One page, three stages: setup (F-20–22) → live (F-24–25) → finished. */
export function Rehearsal({ projectId, title, timeLimitS, slides, hasScript }: Props) {
  const media = useMedia();
  const [stage, setStage] = useState<Stage>({ kind: "setup" });
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);

  async function onStart(choice: SetupChoice) {
    if (media.state.status !== "ready") return;
    setStarting(true);
    setStartError(null);
    const audioOnly = media.state.audioOnly;
    const result = await startSession({
      projectId,
      type: choice.type,
      slideFrom: choice.type === "range" ? choice.from : null,
      slideTo: choice.type === "range" ? choice.to : null,
      script: choice.script,
      showCamera: choice.showCamera,
      audioOnly,
      confidence: choice.confidence,
    });
    setStarting(false);
    if (!result.ok) {
      setStartError(result.message);
      return;
    }
    setStage({
      kind: "live",
      sessionId: result.data.sessionId,
      choice,
      slides: sessionSlides(slides, choice.type, choice.from, choice.to),
      audioOnly,
    });
  }

  async function save(stageNow: Extract<Stage, { kind: "live" | "saving" }>, result: LiveResult) {
    setStage({ ...stageNow, kind: "saving", result, error: null });
    const saved = await finishSession({
      projectId,
      sessionId: stageNow.sessionId,
      durationMs: Math.round(result.durationMs),
      endedBy: result.endedBy,
      events: result.events,
    });
    if (!saved.ok) {
      setStage({ ...stageNow, kind: "saving", result, error: saved.message });
      return;
    }
    media.release();
    setStage({ ...stageNow, kind: "done", result, status: saved.data.status });
  }

  if (stage.kind === "live") {
    return (
      <Live
        slides={stage.slides}
        totalSlides={slides.length}
        timeLimitMs={timeLimitS * 1000}
        scriptMode={stage.choice.script}
        stream={media.state.status === "ready" ? media.state.stream : null}
        showCamera={stage.choice.showCamera && !stage.audioOnly}
        onFinish={(result) => void save(stage, result)}
      />
    );
  }

  if (stage.kind === "saving") {
    return (
      <main className="mx-auto flex min-h-full max-w-[600px] flex-col justify-center gap-5 px-10 py-16">
        {stage.error ? (
          <>
            <h1 className="text-[28px] font-bold">We couldn&apos;t save your rehearsal yet</h1>
            <p role="alert" className="text-muted-foreground">
              {stage.error} Your timing is kept on this page until it saves.
            </p>
            <div>
              <button
                type="button"
                onClick={() => void save(stage, stage.result)}
                className="inline-flex min-h-[52px] items-center rounded-xl bg-primary px-6 font-semibold text-primary-foreground hover:bg-primary/90"
              >
                Try again
              </button>
            </div>
          </>
        ) : (
          <p role="status" className="flex items-center gap-3 text-muted-foreground">
            <span
              aria-hidden="true"
              className="size-5 animate-spin rounded-full border-2 border-accent border-t-primary motion-reduce:animate-none"
            />
            Saving your rehearsal…
          </p>
        )}
      </main>
    );
  }

  if (stage.kind === "done") {
    return (
      <Finished
        projectId={projectId}
        sessionId={stage.sessionId}
        status={stage.status}
        result={stage.result}
        slides={stage.slides}
        preConfidence={stage.choice.confidence}
        hasScript={hasScript}
      />
    );
  }

  if (media.state.status === "problem") {
    return (
      <Blocked
        projectId={projectId}
        title={title}
        problem={media.state.problem}
        onRetry={media.retry}
        onAudioOnly={media.continueAudioOnly}
      />
    );
  }

  return (
    <Setup
      projectId={projectId}
      title={title}
      slides={slides}
      hasScript={hasScript}
      media={media}
      starting={starting}
      error={startError}
      onStart={(choice) => void onStart(choice)}
    />
  );
}
