"use client";

import Link from "next/link";
import { useEffect, useId, useState } from "react";
import { FormError } from "@/components/form";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  type RehearsalSlide,
  SCRIPT_MODE_LABELS,
  type ScriptMode,
  type SessionType,
  formatClock,
  plannedSeconds,
  sessionSlides,
} from "@/lib/rehearsal";
import { useOnline } from "@/lib/use-online";
import { cn } from "@/lib/utils";
import { type useMedia, useLighting, useMicLevel } from "./use-media";

export type SetupChoice = {
  type: SessionType;
  from: number;
  to: number;
  script: ScriptMode;
  showCamera: boolean;
  saveVideo: boolean;
  confidence: number;
};

type Props = {
  projectId: string;
  title: string;
  slides: RehearsalSlide[];
  hasScript: boolean;
  media: ReturnType<typeof useMedia>;
  starting: boolean;
  error: string | null;
  onStart: (choice: SetupChoice) => void;
};

const CONFIDENCE = [1, 2, 3, 4, 5];

/** Rehearsal setup (F-20, F-21): camera and mic checks, confidence, what to practise. */
export function Setup(props: Props) {
  const { media, slides, hasScript } = props;
  const online = useOnline();
  const stream = media.state.status === "ready" ? media.state.stream : null;
  const audioOnly = media.state.status === "ready" && media.state.audioOnly;
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const { level, heardAt } = useMicLevel(stream);
  const lighting = useLighting(video, Boolean(stream) && !audioOnly);
  const [now, setNow] = useState(() => Date.now());

  const [confidence, setConfidence] = useState<number | null>(null);
  const [type, setType] = useState<SessionType>("full");
  const [from, setFrom] = useState(1);
  const [to, setTo] = useState(Math.min(slides.length, 3));
  const [script, setScript] = useState<ScriptMode>(hasScript ? "keywords" : "hidden");
  const [showCamera, setShowCamera] = useState(false);
  const [saveVideo, setSaveVideo] = useState(true);

  // Re-evaluate "heard you recently" as time passes.
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, []);

  const micHeard = heardAt !== null && now - heardAt < 4000;
  const chosen = sessionSlides(slides, type, from, to);
  const planned = plannedSeconds(chosen);
  const ready = media.state.status === "ready";
  const blockers = [
    !ready ? "Waiting for your camera and microphone." : null,
    confidence === null ? "Choose how confident you feel." : null,
    !online ? "You're offline. Reconnect to start." : null,
  ].filter((b): b is string => Boolean(b));

  function start() {
    if (blockers.length || confidence === null) return;
    props.onStart({
      type,
      from,
      to,
      script,
      showCamera,
      saveVideo: saveVideo && !audioOnly,
      confidence,
    });
  }

  return (
    <div className="flex min-h-full flex-1 flex-col">
      <header className="px-10 py-4">
        <Link
          href={hasScript ? `/projects/${props.projectId}/prep` : `/projects/${props.projectId}`}
          className="inline-flex min-h-11 items-center gap-2 font-semibold text-primary"
        >
          <span aria-hidden="true">←</span>
          {props.title}
        </Link>
      </header>

      <main className="flex-1 px-10 pt-2 pb-14">
        <div className="mx-auto flex max-w-[1040px] flex-wrap items-start gap-12">
          <section
            className="flex min-w-0 flex-[1_1_460px] flex-col gap-4"
            aria-label="Camera and microphone"
          >
            <div className="relative flex aspect-[4/3] items-center justify-center overflow-hidden rounded-[20px] bg-[#1B1E26]">
              {audioOnly ? (
                <p className="px-8 text-center text-sm text-[#A3A9B5]">
                  Audio-only rehearsal. You&apos;ll get voice, pace, filler and content feedback,
                  but no body-language score.
                </p>
              ) : stream ? (
                <>
                  <video
                    ref={(el) => {
                      if (el && el.srcObject !== stream) el.srcObject = stream;
                      setVideo(el);
                    }}
                    autoPlay
                    muted
                    playsInline
                    aria-label="Your camera preview"
                    className="size-full -scale-x-100 object-cover"
                  />
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute top-[16%] right-[24%] bottom-0 left-[24%] rounded-t-[140px] border-2 border-b-0 border-dashed border-[#F2A65A]"
                  />
                </>
              ) : (
                <p role="status" className="text-sm text-[#A3A9B5]">
                  Asking for your camera and microphone…
                </p>
              )}
            </div>

            <div className="flex gap-3">
              {!audioOnly ? (
                <DevicePicker
                  label="Camera"
                  devices={media.cameras}
                  value={media.choice.cameraId ?? currentDevice(stream, "video")}
                  onChange={(cameraId) => media.choose({ cameraId })}
                />
              ) : null}
              <DevicePicker
                label="Microphone"
                devices={media.mics}
                value={media.choice.micId ?? currentDevice(stream, "audio")}
                onChange={(micId) => media.choose({ micId })}
              />
            </div>

            {stream ? (
              <ul
                className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm"
                aria-label="Checks"
              >
                <li className="flex items-center gap-2.5">
                  <span
                    aria-hidden="true"
                    className="relative h-2 w-12 overflow-hidden rounded-full bg-muted"
                  >
                    <span
                      className="absolute inset-y-0 left-0 rounded-full bg-primary transition-[width] duration-100 motion-reduce:transition-none"
                      style={{ width: `${Math.round(level * 100)}%` }}
                    />
                  </span>
                  <Check ok={micHeard}>
                    {micHeard ? "Mic level good" : "Say something to test your mic"}
                  </Check>
                </li>
                {!audioOnly && lighting ? (
                  <li>
                    <Check ok={lighting === "ok"}>
                      {lighting === "ok"
                        ? "Lighting"
                        : lighting === "dark"
                          ? "Too dark: face a window or a lamp"
                          : "Too bright behind or in front of you"}
                    </Check>
                  </li>
                ) : null}
                {!audioOnly ? (
                  <li className="text-muted-foreground">
                    Line up your head and shoulders with the outline
                  </li>
                ) : null}
              </ul>
            ) : null}
          </section>

          <section className="flex min-w-0 flex-[1_1_400px] flex-col gap-7">
            <h1 className="text-[28px] font-bold">Ready when you are</h1>

            <fieldset className="flex flex-col gap-2.5">
              <legend className="mb-2.5 font-semibold">How confident do you feel right now?</legend>
              <div
                className="grid grid-cols-5 gap-2"
                role="group"
                aria-label="Confidence from 1, very nervous, to 5, very confident"
              >
                {CONFIDENCE.map((n) => (
                  <button
                    key={n}
                    type="button"
                    aria-pressed={confidence === n}
                    onClick={() => setConfidence(n)}
                    className={cn(
                      "min-h-12 rounded-xl border border-border bg-card text-base font-bold focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none",
                      confidence === n &&
                        "border-2 border-primary bg-accent text-accent-foreground",
                    )}
                  >
                    {n}
                  </button>
                ))}
              </div>
              <div className="flex justify-between text-xs text-muted-foreground">
                <span>Very nervous</span>
                <span>Very confident</span>
              </div>
            </fieldset>

            <fieldset className="flex flex-col gap-3">
              <legend className="mb-3 font-semibold">What are you practising?</legend>
              <div
                className="flex overflow-hidden rounded-xl border border-border bg-card"
                role="group"
                aria-label="Session type"
              >
                <Segment on={type === "full"} onClick={() => setType("full")}>
                  Full run
                </Segment>
                <Segment
                  on={type === "range"}
                  onClick={() => setType("range")}
                  disabled={slides.length < 2}
                >
                  Some slides
                </Segment>
                <Segment on={false} disabled aria-describedby="qa-later">
                  Q&amp;A only
                </Segment>
              </div>
              {type === "range" ? (
                <div className="flex flex-wrap items-center gap-2.5 rounded-xl border border-border bg-card px-4 py-3.5">
                  <SlideSelect
                    label="From"
                    slides={slides}
                    value={from}
                    onChange={(v) => {
                      setFrom(v);
                      if (to < v) setTo(v);
                    }}
                  />
                  <SlideSelect
                    label="to"
                    slides={slides.filter((s) => s.index >= from)}
                    value={to}
                    onChange={setTo}
                  />
                  {planned ? (
                    <span className="text-[13px] text-muted-foreground">
                      about {formatClock(planned * 1000)}
                    </span>
                  ) : null}
                </div>
              ) : null}
              <p id="qa-later" className="text-xs text-muted-foreground">
                Q&amp;A practice with an examiner comes in a later update.
              </p>
            </fieldset>

            <details className="group">
              <summary className="flex min-h-11 cursor-pointer items-center font-semibold text-primary">
                Session options
              </summary>
              <div className="flex flex-col pt-1">
                <div className="flex items-center justify-between gap-4 py-2.5 text-[13.5px]">
                  <label htmlFor="script-mode">Script on screen</label>
                  <select
                    id="script-mode"
                    value={script}
                    onChange={(e) => setScript(e.target.value as ScriptMode)}
                    disabled={!hasScript}
                    className="min-h-11 rounded-[10px] border border-border bg-card px-2.5"
                  >
                    {(Object.keys(SCRIPT_MODE_LABELS) as ScriptMode[]).map((m) => (
                      <option key={m} value={m}>
                        {SCRIPT_MODE_LABELS[m]}
                      </option>
                    ))}
                  </select>
                </div>
                {!hasScript ? (
                  <p className="pb-2 text-xs text-muted-foreground">
                    Draft a script in the prep workspace to see it while you rehearse.
                  </p>
                ) : null}
                <div className="flex min-h-11 items-center justify-between gap-4 py-2.5 text-[13.5px]">
                  <label htmlFor="show-camera">Show my camera</label>
                  <Switch
                    id="show-camera"
                    checked={showCamera && !audioOnly}
                    disabled={audioOnly}
                    onCheckedChange={setShowCamera}
                  />
                </div>
                <div className="flex min-h-11 items-center justify-between gap-4 py-2.5 text-[13.5px]">
                  <label htmlFor="save-video">Save video for replay</label>
                  <Switch
                    id="save-video"
                    checked={saveVideo && !audioOnly}
                    disabled={audioOnly}
                    onCheckedChange={setSaveVideo}
                    aria-describedby="save-video-note"
                  />
                </div>
                <p id="save-video-note" className="pb-2 text-xs text-muted-foreground">
                  {audioOnly
                    ? "Audio-only run: your voice is recorded for feedback, no video."
                    : saveVideo
                      ? "Kept privately in your account until you delete it. Audio is always recorded for feedback."
                      : "Only audio is recorded, for your feedback. You won't be able to replay this run."}
                </p>
              </div>
            </details>

            <div className="flex flex-col gap-3">
              <FormError message={props.error} />
              <Button
                type="button"
                onClick={start}
                disabled={blockers.length > 0 || props.starting}
                aria-describedby={blockers.length ? "start-blockers" : undefined}
                className="min-h-[52px] rounded-xl text-[15px] font-semibold"
              >
                {props.starting ? "Starting…" : "Start rehearsal"}
              </Button>
              {blockers.length ? (
                <p id="start-blockers" className="text-center text-[13px] text-muted-foreground">
                  {blockers[0]}
                </p>
              ) : (
                <p className="text-center text-[13px] text-muted-foreground">
                  Use → or Space for the next slide and ← to go back.
                </p>
              )}
            </div>
          </section>
        </div>
      </main>
    </div>
  );
}

function currentDevice(stream: MediaStream | null, kind: "audio" | "video"): string | undefined {
  const track = kind === "audio" ? stream?.getAudioTracks()[0] : stream?.getVideoTracks()[0];
  return track?.getSettings().deviceId;
}

function DevicePicker({
  label,
  devices,
  value,
  onChange,
}: {
  label: string;
  devices: MediaDeviceInfo[];
  value: string | undefined;
  onChange: (id: string) => void;
}) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
      <label htmlFor={id} className="text-xs font-semibold text-muted-foreground">
        {label}
      </label>
      <select
        id={id}
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value)}
        disabled={devices.length === 0}
        className="min-h-11 w-full rounded-[10px] border border-border bg-card px-2.5 text-sm font-normal text-foreground"
      >
        {devices.length === 0 ? <option value="">Default</option> : null}
        {devices.map((d, i) => (
          <option key={d.deviceId} value={d.deviceId}>
            {d.label || `${label} ${i + 1}`}
          </option>
        ))}
      </select>
    </div>
  );
}

function Check({ ok, children }: { ok: boolean; children: React.ReactNode }) {
  return (
    <span
      className={cn("flex items-center gap-2.5", !ok && "font-semibold text-attention-foreground")}
    >
      <span
        aria-hidden="true"
        className={cn("size-2 rounded-full", ok ? "bg-primary" : "bg-attention")}
      />
      {children}
    </span>
  );
}

function Segment({
  on,
  children,
  ...rest
}: { on: boolean; children: React.ReactNode } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      aria-pressed={on}
      className={cn(
        "min-h-12 flex-1 font-medium text-[#3A3F48] focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none focus-visible:ring-inset disabled:cursor-not-allowed disabled:text-muted-foreground/70",
        on && "bg-accent font-semibold text-accent-foreground",
      )}
      {...rest}
    >
      {children}
    </button>
  );
}

function SlideSelect({
  label,
  slides,
  value,
  onChange,
}: {
  label: string;
  slides: RehearsalSlide[];
  value: number;
  onChange: (v: number) => void;
}) {
  const id = useId();
  return (
    <span className="flex items-center gap-2 text-[13.5px]">
      <label htmlFor={id}>{label}</label>
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="min-h-11 max-w-[220px] rounded-[10px] border border-border bg-card px-2.5"
      >
        {slides.map((s) => (
          <option key={s.index} value={s.index}>
            {s.index} · {s.title ?? `Slide ${s.index}`}
          </option>
        ))}
      </select>
    </span>
  );
}
