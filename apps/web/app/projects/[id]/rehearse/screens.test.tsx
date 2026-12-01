import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RehearsalSlide } from "@/lib/rehearsal";

const recordCheckin = vi.fn();
vi.mock("./actions", () => ({
  recordCheckin: (input: unknown) => recordCheckin(input),
  startSession: vi.fn(),
  finishSession: vi.fn(),
}));
vi.mock("./use-media", () => ({
  useMicLevel: () => ({ level: 0.4, heardAt: Date.now() }),
  useLighting: () => "dark",
  useMedia: vi.fn(),
}));

import { Blocked } from "./blocked";
import { Finished } from "./finished";
import { Setup } from "./setup";

const projectId = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const slides: RehearsalSlide[] = [1, 2, 3, 4].map((i) => ({
  index: i,
  title: `Slide title ${i}`,
  imageUrl: null,
  text: "",
  keywords: [],
  budgetSeconds: 60,
}));

function setOnline(value: boolean) {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });
}

function fakeMedia(over: Record<string, unknown> = {}) {
  const track = { getSettings: () => ({ deviceId: "cam1" }) };
  const stream = {
    getVideoTracks: () => [track],
    getAudioTracks: () => [{ getSettings: () => ({ deviceId: "mic1" }) }],
  } as unknown as MediaStream;
  return {
    state: { status: "ready", stream, audioOnly: false },
    cameras: [{ deviceId: "cam1", label: "HD Webcam", kind: "videoinput" }],
    mics: [{ deviceId: "mic1", label: "Headset", kind: "audioinput" }],
    choice: {},
    choose: vi.fn(),
    continueAudioOnly: vi.fn(),
    retry: vi.fn(),
    release: vi.fn(),
    ...over,
  } as never;
}

describe("Setup", () => {
  beforeEach(() => setOnline(true));

  function renderSetup(over: Partial<Parameters<typeof Setup>[0]> = {}) {
    const onStart = vi.fn();
    render(
      <Setup
        projectId={projectId}
        title="FYP defence"
        slides={slides}
        hasScript
        media={fakeMedia()}
        starting={false}
        error={null}
        onStart={onStart}
        {...over}
      />,
    );
    return onStart;
  }

  it("shows the checks and waits for a confidence choice", async () => {
    const onStart = renderSetup();
    expect(screen.getByText("Mic level good")).toBeInTheDocument();
    expect(screen.getByText("Too dark: face a window or a lamp")).toBeInTheDocument();
    const start = screen.getByRole("button", { name: "Start rehearsal" });
    expect(start).toBeDisabled();
    expect(screen.getByText("Choose how confident you feel.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Q&A only" })).toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: "4" }));
    expect(start).toBeEnabled();
    await userEvent.click(start);
    expect(onStart).toHaveBeenCalledWith({
      type: "full",
      from: 1,
      to: 3,
      script: "keywords",
      showCamera: false,
      saveVideo: true,
      confidence: 4,
    });
  });

  it("practises a range of slides and shows its planned time", async () => {
    const onStart = renderSetup();
    await userEvent.click(screen.getByRole("button", { name: "Some slides" }));
    await userEvent.selectOptions(screen.getByLabelText("From"), "2");
    await userEvent.selectOptions(screen.getByLabelText("to"), "4");
    expect(screen.getByText("about 3:00")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "2" }));
    await userEvent.click(screen.getByRole("button", { name: "Start rehearsal" }));
    expect(onStart).toHaveBeenCalledWith(
      expect.objectContaining({ type: "range", from: 2, to: 4 }),
    );
  });

  it("hides the script option without a script and blocks starting offline", () => {
    setOnline(false);
    renderSetup({ hasScript: false });
    expect(screen.getByLabelText("Script on screen")).toBeDisabled();
    expect(screen.getByText(/Draft a script in the prep workspace/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start rehearsal" })).toBeDisabled();
  });
});

describe("Blocked", () => {
  it("offers audio only when just the camera is blocked", async () => {
    const onRetry = vi.fn();
    const onAudioOnly = vi.fn();
    const { unmount } = render(
      <Blocked
        projectId={projectId}
        title="FYP"
        problem="camera_blocked"
        onRetry={onRetry}
        onAudioOnly={onAudioOnly}
      />,
    );
    expect(screen.getByRole("heading", { name: "We can't reach your camera" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Rehearse with audio only" }));
    expect(onAudioOnly).toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalled();
    unmount();

    render(
      <Blocked
        projectId={projectId}
        title="FYP"
        problem="mic_blocked"
        onRetry={onRetry}
        onAudioOnly={onAudioOnly}
      />,
    );
    expect(
      screen.getByRole("heading", { name: "We can't reach your microphone" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Rehearse with audio only" }),
    ).not.toBeInTheDocument();
  });
});

describe("Finished", () => {
  const result = {
    durationMs: 130_000,
    endedBy: "user" as const,
    events: [
      { t_ms: 0, slide: 1, kind: "enter" as const },
      { t_ms: 50_000, slide: 2, kind: "enter" as const },
    ],
  };

  beforeEach(() => recordCheckin.mockReset().mockResolvedValue({ ok: true, data: null }));

  it("shows the recording upload and a recording problem", () => {
    render(
      <Finished
        projectId={projectId}
        sessionId={projectId}
        status="recorded"
        result={result}
        slides={slides}
        preConfidence={2}
        hasScript
        recordError="Part of your recording couldn't be saved on this device."
        upload={{
          sessionId: projectId,
          projectId,
          phase: "offline",
          pendingBytes: 1024 * 1024,
          sentBytes: 0,
          recording: false,
        }}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("couldn't be saved");
    const upload = screen.getByRole("region", { name: "Recording upload" });
    expect(upload).toHaveTextContent("Waiting for your connection");
    expect(upload).toHaveTextContent("1.0 MB left");
  });

  it("records how the student feels and lists time per slide", async () => {
    render(
      <Finished
        projectId={projectId}
        sessionId={projectId}
        status="recorded"
        result={result}
        slides={slides}
        preConfidence={2}
        hasScript
      />,
    );
    expect(screen.getByRole("heading", { name: "Rehearsal saved" })).toBeInTheDocument();
    expect(screen.getByText("You felt 2/5 before you started.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "4" }));
    expect(recordCheckin).toHaveBeenCalledWith({ sessionId: projectId, confidence: 4 });
    expect(await screen.findByText(/We'll track how this changes/)).toBeInTheDocument();
    const rows = within(screen.getByRole("list")).getAllByRole("listitem");
    expect(rows[1]).toHaveTextContent("Slide title 21:20 of 1:00");
    expect(rows[1]).toHaveTextContent("over your plan");
    expect(screen.getByRole("link", { name: "Back to prep workspace" })).toBeInTheDocument();
  });

  it("explains that short talks aren't scored", () => {
    render(
      <Finished
        projectId={projectId}
        sessionId={projectId}
        status="too_short"
        result={{ ...result, durationMs: 30_000 }}
        slides={slides}
        preConfidence={3}
        hasScript={false}
      />,
    );
    expect(screen.getByRole("heading", { name: "That was under a minute" })).toBeInTheDocument();
    expect(screen.queryByText(/How do you feel now/)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to project" })).toBeInTheDocument();
  });
});
