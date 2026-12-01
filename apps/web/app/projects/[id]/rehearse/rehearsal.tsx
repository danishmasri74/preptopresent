"use client";

import { useRouter } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Recorder, RecorderError } from "@/lib/recording/recorder";
import { openDb, updateRecording } from "@/lib/recording/store";
import { uploader } from "@/lib/recording/uploader";
import { useUploads } from "@/lib/recording/use-uploads";
import { type RehearsalSlide, sessionSlides } from "@/lib/rehearsal";
import { finishSession, startSession } from "./actions";
import { Blocked } from "./blocked";
import { Finished } from "./finished";
import { Live, type LiveResult } from "./live";
import { Setup, type SetupChoice } from "./setup";
import { useMedia } from "./use-media";

type Props = {
  projectId: string;
  userId: string;
  title: string;
  timeLimitS: number;
  slides: RehearsalSlide[];
  hasScript: boolean;
};

const OFFLINE_START = "We couldn't reach PrepToPresent. Check your connection and try again.";
const OFFLINE_SAVE =
  "You seem to be offline. Your recording is safe on this device, and we'll save it as soon as you're back online.";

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

/**
 * One page, three stages: setup (F-20–22) → live (F-24–25) → finished. The run is recorded to this
 * device and uploaded in the background (F-31), so finishing never waits for the upload.
 */
export function Rehearsal({ projectId, userId, title, timeLimitS, slides, hasScript }: Props) {
  const media = useMedia();
  const router = useRouter();
  const [stage, setStage] = useState<Stage>({ kind: "setup" });
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const recorder = useRef<Recorder | null>(null);
  const [recordError, setRecordError] = useState<string | null>(null);
  const uploads = useUploads(userId);

  // Leaving mid-run: stop recording; what was recorded is finished and uploaded on the next visit.
  useEffect(() => () => recorder.current?.abandon(), []);

  // Next.js keeps a page's state when you navigate away (Cache Components hide it with <Activity>),
  // but coming back to Rehearse should always start a new run. Reset as the page is hidden, and
  // bump `visit` so a start or save still in flight from the old visit can't change this one.
  const visit = useRef(0);
  useLayoutEffect(
    () => () => {
      visit.current += 1;
      setStage({ kind: "setup" });
      setStarting(false);
      setStartError(null);
      setRecordError(null);
    },
    [],
  );

  // Saving failed (usually offline): try again by itself when the connection comes back.
  useEffect(() => {
    if (stage.kind !== "saving" || !stage.error) return;
    const retry = () => void save(stage, stage.result);
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- save is recreated each render; stage drives this
  }, [stage]);

  async function onStart(choice: SetupChoice) {
    if (media.state.status !== "ready") return;
    const stream = media.state.stream;
    setStarting(true);
    setStartError(null);
    // Check the browser can record and buffer before creating the session.
    if (typeof MediaRecorder === "undefined") {
      setStarting(false);
      setStartError("This browser can't record. Use the latest Chrome, Edge or Firefox.");
      return;
    }
    try {
      await openDb();
    } catch {
      setStarting(false);
      setStartError(
        "Your browser isn't letting us save the recording on this device. Check that it isn't in a strict private mode, then try again.",
      );
      return;
    }
    const audioOnly = media.state.audioOnly;
    const thisVisit = visit.current;
    // A server action rejects (rather than returning an error) when the network is down.
    const result = await startSession({
      projectId,
      type: choice.type,
      slideFrom: choice.type === "range" ? choice.from : null,
      slideTo: choice.type === "range" ? choice.to : null,
      script: choice.script,
      showCamera: choice.showCamera,
      saveVideo: choice.saveVideo,
      audioOnly,
      confidence: choice.confidence,
    }).catch(() => ({ ok: false as const, message: OFFLINE_START }));
    if (visit.current !== thisVisit) return; // left the page while starting
    if (!result.ok) {
      setStarting(false);
      setStartError(result.message);
      return;
    }
    const sessionId = result.data.sessionId;
    try {
      recorder.current = await Recorder.start({
        sessionId,
        userId,
        projectId,
        stream,
        video: choice.saveVideo && !audioOnly,
        onPartReady: () => void uploader().process(sessionId),
      });
    } catch (error) {
      setStarting(false);
      setStartError(
        error instanceof RecorderError ? error.message : "We couldn't start recording. Try again.",
      );
      return;
    }
    if (visit.current !== thisVisit) {
      // Left while the recorder was starting: stop it; the uploader discards the near-empty run.
      recorder.current?.abandon();
      recorder.current = null;
      return;
    }
    setStarting(false);
    setStage({
      kind: "live",
      sessionId: result.data.sessionId,
      choice,
      slides: sessionSlides(slides, choice.type, choice.from, choice.to),
      audioOnly,
    });
  }

  async function save(stageNow: Extract<Stage, { kind: "live" | "saving" }>, result: LiveResult) {
    const thisVisit = visit.current;
    // The recording is safe on this device either way; only the screen must not change after leaving.
    const show = (next: Stage) => {
      if (visit.current === thisVisit) setStage(next);
    };
    setStage({ ...stageNow, kind: "saving", result, error: null });
    const rec = recorder.current;
    let partial = false;
    if (rec) {
      recorder.current = null;
      try {
        await rec.stop({
          durationMs: Math.round(result.durationMs),
          endedBy: result.endedBy,
          events: result.events,
        });
      } catch (error) {
        partial = true;
        setRecordError(
          error instanceof RecorderError ? error.message : "Part of your recording wasn't saved.",
        );
      }
    }
    const saved = await finishSession({
      projectId,
      sessionId: stageNow.sessionId,
      durationMs: Math.round(result.durationMs),
      endedBy: result.endedBy,
      events: result.events,
    }).catch(() => ({ ok: false as const, message: OFFLINE_SAVE }));
    if (!saved.ok) {
      show({ ...stageNow, kind: "saving", result, error: saved.message });
      return;
    }
    if (visit.current === thisVisit) media.release();
    await updateRecording(stageNow.sessionId, () => ({ sessionStatus: saved.data.status })).catch(
      () => undefined,
    );
    void uploader().process(stageNow.sessionId);
    if (saved.data.status !== "too_short" && visit.current === thisVisit) {
      // Recorded: the processing screen (F-30) takes over while the upload and analysis run.
      router.push(
        `/projects/${projectId}/sessions/${stageNow.sessionId}${partial ? "?note=partial" : ""}`,
      );
      return;
    }
    show({ ...stageNow, kind: "done", result, status: saved.data.status });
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
        onPauseChange={(paused) =>
          paused ? recorder.current?.pause() : recorder.current?.resume()
        }
        onTimeline={(timeline) => recorder.current?.setTimeline(timeline)}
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
        upload={uploads.find((u) => u.sessionId === stage.sessionId)}
        recordError={recordError}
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
