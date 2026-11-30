"use client";

import Link from "next/link";
import { Button } from "@/components/ui/button";
import type { MediaProblem } from "@/lib/rehearsal";

type Props = {
  projectId: string;
  title: string;
  problem: MediaProblem;
  onRetry: () => void;
  onAudioOnly: () => void;
};

const COPY: Record<
  MediaProblem,
  {
    heading: string;
    intro: string;
    steps: React.ReactNode[];
    more: string[];
    device: "camera" | "mic";
  }
> = {
  camera_blocked: {
    heading: "We can't reach your camera",
    intro:
      "Your browser blocked access. The microphone is working. Here's how to allow the camera:",
    steps: [
      <>
        Click the <strong>camera icon</strong> or the <strong>site settings icon</strong> at the
        left or right end of your browser&apos;s address bar.
      </>,
      <>
        Choose <strong>Allow</strong> for the camera on this site.
      </>,
      <>
        Press <strong>Try again</strong> below.
      </>,
    ],
    more: [
      "Check for a privacy shutter or a camera on/off key on your laptop.",
      "Close other apps that might be using the camera, like Teams or Zoom.",
      "On Windows, open Settings → Privacy & security → Camera and allow your browser.",
    ],
    device: "camera",
  },
  mic_blocked: {
    heading: "We can't reach your microphone",
    intro: "Your browser blocked access. Rehearsals need a microphone, so here's how to allow it:",
    steps: [
      <>
        Click the <strong>site settings icon</strong> at the left end of your browser&apos;s address
        bar.
      </>,
      <>
        Choose <strong>Allow</strong> for the microphone (and the camera, for body-language
        feedback).
      </>,
      <>
        Press <strong>Try again</strong> below.
      </>,
    ],
    more: [
      "Check that your microphone isn't muted with a key or switch.",
      "On Windows, open Settings → Privacy & security → Microphone and allow your browser.",
    ],
    device: "mic",
  },
  no_mic: {
    heading: "We couldn't find a microphone",
    intro: "Rehearsals need a microphone to hear your talk.",
    steps: [
      <>Plug in a headset or a USB microphone, or turn on your laptop&apos;s built-in one.</>,
      <>
        Press <strong>Try again</strong> below.
      </>,
    ],
    more: ["If you chose a microphone that's now unplugged, Try again uses your default one."],
    device: "mic",
  },
  in_use: {
    heading: "Your camera or microphone is busy",
    intro: "Another app or browser tab is using it right now.",
    steps: [
      <>Close Teams, Zoom or other tabs that use your camera or microphone.</>,
      <>
        Press <strong>Try again</strong> below.
      </>,
    ],
    more: ["Restarting your browser releases devices that are stuck."],
    device: "camera",
  },
  unsupported: {
    heading: "This browser can't record a rehearsal",
    intro: "PrepToPresent works in the latest Chrome, Edge and Firefox on a laptop or desktop.",
    steps: [
      <>Open this page in one of those browsers.</>,
      <>Allow the camera and microphone when asked.</>,
    ],
    more: ["Rehearsals also need a secure (https) connection."],
    device: "mic",
  },
};

/** Permission-blocked and device problems with recovery steps (F-22). */
export function Blocked({ projectId, title, problem, onRetry, onAudioOnly }: Props) {
  const copy = COPY[problem];
  return (
    <div className="flex min-h-full flex-1 flex-col">
      <header className="px-10 py-4">
        <Link
          href={`/projects/${projectId}`}
          className="inline-flex min-h-11 items-center gap-2 font-semibold text-primary"
        >
          <span aria-hidden="true">←</span>
          {title}
        </Link>
      </header>
      <main className="flex-1 px-10 pt-8 pb-14">
        <div className="mx-auto flex max-w-[600px] flex-col gap-7">
          <div className="flex size-16 items-center justify-center rounded-[20px] bg-attention-soft">
            <svg
              width="30"
              height="30"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              className="text-attention-foreground"
            >
              {copy.device === "camera" ? (
                <>
                  <rect x="3" y="6" width="13" height="12" rx="2" />
                  <path d="M16 10l5-3v10l-5-3M3 3l18 18" />
                </>
              ) : (
                <>
                  <rect x="9" y="3" width="6" height="11" rx="3" />
                  <path d="M5 11a7 7 0 0 0 14 0M12 18v3M3 3l18 18" />
                </>
              )}
            </svg>
          </div>
          <div className="flex flex-col gap-2">
            <h1 className="text-[30px] font-bold">{copy.heading}</h1>
            <p className="text-[15px] leading-relaxed text-muted-foreground">{copy.intro}</p>
          </div>

          <div className="rounded-[20px] border border-border bg-card px-7 py-6">
            <ol className="flex list-decimal flex-col gap-3 pl-5 text-[15px] leading-normal">
              {copy.steps.map((step, i) => (
                <li key={i}>{step}</li>
              ))}
            </ol>
          </div>

          <details>
            <summary className="flex min-h-11 cursor-pointer items-center font-semibold text-primary">
              Still not working?
            </summary>
            <ul className="flex list-disc flex-col gap-2 pt-1 pl-5 leading-normal text-[#3A3F48]">
              {copy.more.map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
          </details>

          <div className="flex flex-wrap items-center gap-5">
            <Button
              type="button"
              onClick={onRetry}
              className="min-h-[52px] rounded-xl px-6 text-[15px] font-semibold"
            >
              Try again
            </Button>
            {problem === "camera_blocked" ? (
              <Button
                type="button"
                variant="link"
                onClick={onAudioOnly}
                className="min-h-11 px-0 text-[15px] font-semibold"
              >
                Rehearse with audio only
              </Button>
            ) : null}
          </div>
          {problem === "camera_blocked" ? (
            <p className="text-[13px] text-muted-foreground">
              Audio-only rehearsals still get voice, pace, filler and content feedback, but no
              body-language score.
            </p>
          ) : null}
        </div>
      </main>
    </div>
  );
}
