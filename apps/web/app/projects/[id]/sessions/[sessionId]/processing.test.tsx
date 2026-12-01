import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Analysis, Metric } from "@/lib/analysis";

const refresh = vi.fn();
const retryAnalysis = vi.fn();
let uploads: { sessionId: string; phase: string }[] = [];

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }));
vi.mock("./actions", () => ({ retryAnalysis: (id: string) => retryAnalysis(id) }));
vi.mock("@/app/projects/[id]/rehearse/actions", () => ({ recordCheckin: vi.fn() }));
vi.mock("@/lib/recording/use-uploads", () => ({ useUploads: () => uploads }));

import { Processing } from "./processing";

const sessionId = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const base = {
  projectId: "p1",
  projectTitle: "FYP Defence",
  sessionId,
  userId: "u1",
  sessionStatus: "analyzing",
  durationS: 97,
  endedBy: "user",
  audioReady: true,
  analysis: null as Analysis | null,
  metrics: [] as Metric[],
  scores: [],
  overview: null,
  slideTitles: { 1: "Intro", 2: "Method" },
  preConfidence: 3,
  postConfidence: null,
  partialRecording: false,
};

const m = (over: Partial<Metric>): Metric => ({
  key: "x",
  value: null,
  score: null,
  quality: "ok",
  slide_index: null,
  detail: {},
  ...over,
});

beforeEach(() => {
  uploads = [];
  refresh.mockReset();
  retryAnalysis.mockReset();
});

describe("Processing", () => {
  it("shows the upload, then the stages, with the check-in while waiting", () => {
    uploads = [{ sessionId, phase: "offline" }];
    render(<Processing {...base} audioReady={false} />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      "Putting your feedback together",
    );
    const progress = screen.getByRole("list", { name: "Progress" });
    expect(
      within(progress)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual([
      expect.stringContaining("Saving your recording"),
      expect.stringContaining("Timing"),
      expect.stringContaining("Listening to your speech"),
      expect.stringContaining("Writing your coaching notes"),
    ]);
    expect(progress).toHaveTextContent("Waiting for your connection");
    expect(screen.getByRole("group", { name: /Confidence now/ })).toBeInTheDocument();
    expect(screen.getByText("You felt 3/5 before you started.")).toBeInTheDocument();
  });

  it("shows timing and speech results as soon as their stages finish", () => {
    render(
      <Processing
        {...base}
        analysis={{
          status: "running",
          stages: { timing: "done", speech: "done", coaching: "running" },
          error_code: null,
        }}
        metrics={[
          m({
            key: "slide_time_s",
            value: 40,
            slide_index: 1,
            detail: { budget_s: 25, over_budget: true },
          }),
          m({ key: "pace_wpm", value: 134.3 }),
          m({ key: "fillers_per_min", value: 0.47, detail: { count: 1 } }),
        ]}
      />,
    );
    expect(screen.getByRole("heading", { name: "Time per slide" })).toBeInTheDocument();
    expect(screen.getByText("Intro")).toBeInTheDocument();
    expect(screen.getByText(/over your plan/)).toBeInTheDocument();
    expect(screen.getByText("134 wpm")).toBeInTheDocument();
    expect(screen.getByText("0.5 / min")).toBeInTheDocument();
  });

  it("shows the score, summary and coaching notes when ready", () => {
    render(
      <Processing
        {...base}
        analysis={{
          status: "ready",
          stages: { timing: "done", speech: "done", coaching: "done" },
          error_code: null,
        }}
        scores={[{ category: "overall", value: 81.7, status: "ok" }]}
        overview={{
          summary: "Steady pace and a clear close.",
          strengths: [{ title: "Steady pace", detail: "134 words per minute." }],
          focus_areas: [
            { title: "Opening fillers", detail: "3 uh at 1:04.", next_action: "Pause instead." },
          ],
        }}
      />,
    );
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Your feedback is ready");
    expect(screen.getByRole("img", { name: "Overall score 82 out of 100" })).toBeInTheDocument();
    expect(screen.getByText("Steady pace and a clear close.")).toBeInTheDocument();
    expect(screen.getByText("Opening fillers")).toBeInTheDocument();
    expect(screen.getByText("Pause instead.")).toBeInTheDocument();
  });

  it("explains a failure and offers a retry when one can help", async () => {
    retryAnalysis.mockResolvedValue({ ok: true, data: null });
    render(
      <Processing
        {...base}
        analysis={{
          status: "failed",
          stages: { timing: "done", speech: "failed", coaching: "pending" },
          error_code: "transcribe_failed",
        }}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("couldn't listen to your recording");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retryAnalysis).toHaveBeenCalledWith(sessionId);
    expect(refresh).toHaveBeenCalled();
  });

  it("doesn't offer a retry when there was no speech", () => {
    render(
      <Processing
        {...base}
        analysis={{
          status: "failed",
          stages: { timing: "done", speech: "failed", coaching: "pending" },
          error_code: "no_speech",
        }}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("couldn't hear any speech");
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });

  it("tells short talks they aren't scored", () => {
    render(<Processing {...base} sessionStatus="too_short" />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("under a minute");
    expect(screen.queryByRole("list", { name: "Progress" })).not.toBeInTheDocument();
  });
});
