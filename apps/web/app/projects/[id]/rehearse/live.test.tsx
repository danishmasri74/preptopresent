import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RehearsalSlide } from "@/lib/rehearsal";
import { Live } from "./live";

const slides: RehearsalSlide[] = [1, 2, 3].map((i) => ({
  index: i,
  title: ["Welcome", "Problem", "Methodology"][i - 1],
  imageUrl: null,
  text: "",
  keywords: [`cue ${i}a`, `cue ${i}b`],
  budgetSeconds: 30,
}));

function renderLive(onFinish = vi.fn(), timeLimitMs = 180_000) {
  render(
    <Live
      slides={slides}
      totalSlides={3}
      timeLimitMs={timeLimitMs}
      scriptMode="keywords"
      stream={null}
      showCamera={false}
      onFinish={onFinish}
    />,
  );
  return onFinish;
}

/** Moves the fake clock forward and lets the 250 ms tick re-render. */
function wait(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

describe("Live", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  });
  afterEach(() => vi.useRealTimers());

  it("shows the slide, its cues and the clock, and changes slides from the keyboard", () => {
    renderLive();
    expect(screen.getByText(/Slide 1 of 3/)).toBeInTheDocument();
    expect(screen.getByText("cue 1a")).toBeInTheDocument();
    expect(screen.getByText("Next: Problem")).toBeInTheDocument();
    wait(5000);
    expect(screen.getByText("0:05")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByText(/Slide 2 of 3/)).toBeInTheDocument();
    expect(screen.getByText("cue 2a")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: " " });
    expect(screen.getByText("Last slide")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "ArrowRight" }); // stays on the last slide
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(screen.getByText(/Slide 2 of 3/)).toBeInTheDocument();
  });

  it("stops the clock while paused and ignores slide keys", () => {
    renderLive();
    wait(4000);
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(screen.getByText("Paused")).toBeInTheDocument();
    wait(10_000);
    expect(screen.getByText("0:04")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByText(/Slide 1 of 3/)).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "Resume" })[0]);
    wait(2000);
    expect(screen.getByText("0:06")).toBeInTheDocument();
  });

  it("asks before finishing under a minute, then saves the timeline", () => {
    const onFinish = renderLive();
    wait(20_000);
    fireEvent.keyDown(window, { key: "ArrowRight" });
    fireEvent.click(screen.getByRole("button", { name: "Finish" }));
    expect(screen.getByRole("alertdialog")).toHaveTextContent(/don't get a score/);
    expect(onFinish).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Finish anyway" }));
    expect(onFinish).toHaveBeenCalledWith({
      durationMs: 20_000,
      endedBy: "user",
      events: [
        { t_ms: 0, slide: 1, kind: "enter" },
        { t_ms: 20_000, slide: 2, kind: "enter" },
      ],
    });
  });

  it("finishes straight away after a minute", () => {
    const onFinish = renderLive();
    wait(65_000);
    fireEvent.click(screen.getByRole("button", { name: "Finish" }));
    expect(onFinish).toHaveBeenCalledWith(expect.objectContaining({ durationMs: 65_000 }));
  });

  it("warns at one minute left and stops at the time limit", () => {
    const onFinish = renderLive(vi.fn(), 120_000);
    wait(59_000);
    expect(screen.queryByText("About 1 minute left")).not.toBeInTheDocument();
    wait(2000);
    expect(screen.getByText("About 1 minute left")).toBeInTheDocument();
    expect(screen.getByText("Your rehearsal stops at 2:00")).toBeInTheDocument();
    wait(60_000);
    expect(onFinish).toHaveBeenCalledTimes(1);
    expect(onFinish).toHaveBeenCalledWith(
      expect.objectContaining({ durationMs: 120_000, endedBy: "time_limit" }),
    );
  });
});
