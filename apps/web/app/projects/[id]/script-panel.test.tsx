import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ScriptSegment, ScriptSummary } from "@/lib/scripts";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
const draftScript = vi.fn();
vi.mock("@/app/projects/actions", () => ({
  draftScript: (input: unknown) => draftScript(input),
}));

import { ScriptDraft, ScriptView } from "./script-panel";

const projectId = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const settings = { style: "key_points" as const, tone: "formal", timeLimitS: 300 };

function script(overrides: Partial<ScriptSummary> = {}): ScriptSummary {
  return {
    id: "s1",
    version: 1,
    status: "ready",
    error_code: null,
    style: "key_points",
    tone: "formal",
    model: "claude-opus-5-5",
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

const slides = [
  { index: 1, title: "Welcome", imageUrl: null },
  { index: 2, title: "Methodology", imageUrl: null },
  { index: 3, title: "Results", imageUrl: null },
];

const segments: ScriptSegment[] = [
  {
    id: "g1",
    slide_index: 1,
    text: "- Greet the panel\n- Say what the talk covers",
    keywords: ["greeting"],
    est_seconds: 40,
    budget_seconds: 45,
    criteria_ids: [],
  },
  {
    id: "g2",
    slide_index: 2,
    text: "- Four agile sprints\n- User study with [your sample size] students",
    keywords: ["agile", "user study"],
    est_seconds: 80,
    budget_seconds: 90,
    criteria_ids: ["c1"],
  },
];

function setOnline(value: boolean) {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });
}

describe("ScriptDraft", () => {
  beforeEach(() => {
    refresh.mockReset();
    draftScript.mockReset();
    setOnline(true);
  });

  it("offers a draft with the project's settings and a rubric tip", async () => {
    draftScript.mockResolvedValue({ ok: true, data: null });
    render(
      <ScriptDraft projectId={projectId} script={null} settings={settings} rubric="unreviewed" />,
    );
    expect(screen.getByText(/Key points · formal tone · 5:00 limit/)).toBeInTheDocument();
    expect(screen.getByText(/review your rubric first/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Draft my script" }));
    expect(draftScript).toHaveBeenCalledWith({ projectId });
    expect(refresh).toHaveBeenCalled();
  });

  it("mentions when there is no rubric", () => {
    render(<ScriptDraft projectId={projectId} script={null} settings={settings} rubric="none" />);
    expect(screen.getByText(/no rubric added/i)).toBeInTheDocument();
  });

  it("shows progress while the script is being written", () => {
    render(
      <ScriptDraft
        projectId={projectId}
        script={script({ status: "generating" })}
        settings={settings}
        rubric="none"
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Drafting your script");
  });

  it("explains a failure and offers to try again, showing action errors", async () => {
    draftScript.mockResolvedValue({ ok: false, message: "We couldn't start your script." });
    render(
      <ScriptDraft
        projectId={projectId}
        script={script({ status: "failed", error_code: "refused" })}
        settings={settings}
        rubric="none"
      />,
    );
    expect(
      screen.getByRole("heading", { name: "We couldn't draft your script" }),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't start your script.");
  });

  it("can't draft while offline", () => {
    setOnline(false);
    render(<ScriptDraft projectId={projectId} script={null} settings={settings} rubric="none" />);
    expect(screen.getByRole("button", { name: "Draft my script" })).toBeDisabled();
  });
});

describe("ScriptView", () => {
  beforeEach(() => {
    refresh.mockReset();
    draftScript.mockReset();
    setOnline(true);
  });

  function renderView(overrides: Partial<Parameters<typeof ScriptView>[0]> = {}) {
    return render(
      <ScriptView
        projectId={projectId}
        script={script()}
        segments={segments}
        slides={slides}
        timeLimitS={300}
        criteriaNames={{ c1: "Methodology" }}
        {...overrides}
      />,
    );
  }

  it("lists each slide's script with timing, keywords, criteria and placeholders", () => {
    renderView();
    expect(screen.getByText(/about 2:00 of 5:00/)).toBeInTheDocument();
    expect(screen.getByText("Greet the panel")).toBeInTheDocument();
    expect(screen.getByText("about 1:20")).toBeInTheDocument();
    expect(screen.getByText("user study")).toBeInTheDocument();
    expect(screen.getByText("Covers: Methodology")).toBeInTheDocument();
    expect(screen.getByText("Fill in: [your sample size]")).toBeInTheDocument();
    expect(screen.getByText("No script for this slide.")).toBeInTheDocument();
    expect(screen.queryByText(/over your limit/)).not.toBeInTheDocument();
  });

  it("warns when the draft runs over the time limit and labels test mode", () => {
    renderView({ timeLimitS: 60, script: script({ model: "mock" }) });
    expect(screen.getByText(/runs about 1:00 over your limit/)).toBeInTheDocument();
    expect(screen.getByText(/test mode/i)).toBeInTheDocument();
  });

  it("redrafts on request", async () => {
    draftScript.mockResolvedValue({ ok: true, data: null });
    renderView();
    await userEvent.click(screen.getByRole("button", { name: "Redraft" }));
    expect(draftScript).toHaveBeenCalledWith({ projectId });
  });
});
