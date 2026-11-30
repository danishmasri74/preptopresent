import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReviewCriterion } from "@/lib/rubrics";
import type { ScriptSegment, ScriptSummary } from "@/lib/scripts";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
const saveSegment = vi.fn();
const requestSegmentEdit = vi.fn();
vi.mock("@/app/projects/actions", () => ({
  saveSegment: (input: unknown) => saveSegment(input),
  requestSegmentEdit: (input: unknown) => requestSegmentEdit(input),
}));

import { PrepWorkspace } from "./prep-workspace";

const projectId = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const script: ScriptSummary = {
  id: "s1",
  version: 1,
  status: "ready",
  error_code: null,
  style: "key_points",
  tone: "formal",
  model: "claude-opus-5-5",
  created_at: new Date().toISOString(),
};

function segment(overrides: Partial<ScriptSegment>): ScriptSegment {
  return {
    id: "g1",
    slide_index: 1,
    text: "- Greet the panel",
    keywords: ["greeting"],
    est_seconds: 20,
    budget_seconds: 30,
    criteria_ids: [],
    edit_status: null,
    edit_error: null,
    edited_by_user: false,
    ...overrides,
  };
}

const segments = [
  segment({}),
  segment({
    id: "g2",
    slide_index: 2,
    text: "- Agile sprints\n- Study with [your sample size] students",
    keywords: ["agile"],
    est_seconds: 60,
    budget_seconds: 45,
    criteria_ids: ["c1"],
  }),
];
const slides = [
  { index: 1, title: "Welcome", imageUrl: null },
  { index: 2, title: "Methodology", imageUrl: null },
];
const criteria: ReviewCriterion[] = [
  {
    id: "c1",
    position: 1,
    name: "Methodology",
    weight: 60,
    description: "",
    coverage: "partial",
    coverage_slides: [2],
    coverage_note: "No justification.",
  },
  {
    id: "c2",
    position: 2,
    name: "Limitations",
    weight: 40,
    description: "",
    coverage: "missing",
    coverage_slides: [],
    coverage_note: null,
  },
];

function renderWorkspace(overrides: Partial<Parameters<typeof PrepWorkspace>[0]> = {}) {
  return render(
    <PrepWorkspace
      projectId={projectId}
      title="FYP defence"
      timeLimitS={60}
      script={script}
      segments={segments}
      slides={slides}
      criteria={criteria}
      initialSlide={1}
      fixCriterionId={null}
      {...overrides}
    />,
  );
}

function setOnline(value: boolean) {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });
}

describe("PrepWorkspace", () => {
  beforeEach(() => {
    refresh.mockReset();
    saveSegment.mockReset().mockResolvedValue({ ok: true, data: { estSeconds: 20 } });
    requestSegmentEdit.mockReset().mockResolvedValue({ ok: true, data: null });
    setOnline(true);
  });

  it("shows totals, the slide list with attention flags and the selected slide", () => {
    renderWorkspace();
    expect(screen.getByText("est. 1:20 of 1:00")).toBeInTheDocument();
    expect(screen.getByText("Time budgets: 1:15 of 1:00")).toBeInTheDocument();
    const nav = screen.getByRole("navigation", { name: "Slides" });
    expect(within(nav).getByRole("button", { name: /Welcome/ })).toHaveAttribute(
      "aria-current",
      "true",
    );
    expect(
      within(nav).getByRole("button", { name: /Methodology.*runs over its time budget/ }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Script for slide 1")).toHaveValue("- Greet the panel");
    expect(screen.getByRole("combobox", { name: /time budget for slide 1/i })).toHaveValue("30");
    expect(screen.getByText(/2 rubric criteria are/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Rehearse" })).toHaveAttribute(
      "href",
      `/projects/${projectId}/rehearse`,
    );
  });

  it("switches slides and shows placeholders, keywords and criteria", async () => {
    renderWorkspace();
    await userEvent.click(screen.getByRole("button", { name: /Methodology/ }));
    expect(screen.getByLabelText("Script for slide 2")).toHaveValue(segments[1].text);
    expect(screen.getByText("Fill in: [your sample size]")).toBeInTheDocument();
    expect(screen.getByText("Covers: Methodology")).toBeInTheDocument();
    expect(window.location.search).toContain("slide=2");
  });

  it("autosaves typing and saves budget changes", async () => {
    renderWorkspace();
    const box = screen.getByLabelText("Script for slide 1");
    await userEvent.type(box, "\n- Say the agenda");
    await waitFor(
      () =>
        expect(saveSegment).toHaveBeenCalledWith({
          projectId,
          segmentId: "g1",
          text: "- Greet the panel\n- Say the agenda",
        }),
      { timeout: 3000 },
    );
    expect(await screen.findByText("Saved")).toBeInTheDocument();

    await userEvent.selectOptions(screen.getByRole("combobox", { name: /time budget/i }), "45");
    expect(saveSegment).toHaveBeenLastCalledWith({ projectId, segmentId: "g1", budgetSeconds: 45 });
    expect(screen.getByText("Time budgets: 1:30 of 1:00")).toBeInTheDocument();
  });

  it("shows a save error", async () => {
    saveSegment.mockResolvedValue({ ok: false, message: "We couldn't save that change." });
    renderWorkspace();
    await userEvent.selectOptions(screen.getByRole("combobox", { name: /time budget/i }), "60");
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't save that change.");
  });

  it("asks for AI rewrites, confirming before regenerating the user's own edits", async () => {
    renderWorkspace({ segments: [segment({ edited_by_user: true }), segments[1]] });
    await userEvent.click(screen.getByRole("button", { name: "Shorten" }));
    expect(requestSegmentEdit).toHaveBeenCalledWith({
      projectId,
      segmentId: "g1",
      instruction: "shorten",
      criterionId: undefined,
    });

    await userEvent.click(screen.getByRole("button", { name: "Regenerate" }));
    expect(screen.getByText(/replaces your edits/)).toBeInTheDocument();
    expect(requestSegmentEdit).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: "Regenerate anyway" }));
    expect(requestSegmentEdit).toHaveBeenLastCalledWith(
      expect.objectContaining({ instruction: "regenerate" }),
    );
  });

  it("locks a slide while it is rewritten and explains failures", () => {
    const { unmount } = renderWorkspace({
      segments: [segment({ edit_status: "pending" }), segments[1]],
    });
    expect(screen.getByRole("status")).toHaveTextContent("Rewriting this slide");
    expect(screen.getByLabelText("Script for slide 1")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Shorten" })).toBeDisabled();
    unmount();

    renderWorkspace({
      segments: [segment({ edit_status: "failed", edit_error: "refused" }), segments[1]],
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      /couldn't rewrite this slide automatically/,
    );
  });

  it("fixes a rubric criterion from the review screen's link", async () => {
    renderWorkspace({ initialSlide: 2, fixCriterionId: "c1" });
    const banner = screen.getByRole("region", { name: "Improve Methodology" });
    expect(banner).toHaveTextContent("only partly covered here. No justification.");
    await userEvent.click(
      within(banner).getByRole("button", { name: "Rewrite this slide to cover it" }),
    );
    expect(requestSegmentEdit).toHaveBeenCalledWith({
      projectId,
      segmentId: "g2",
      instruction: "cover_criterion",
      criterionId: "c1",
    });
    expect(screen.queryByRole("region", { name: "Improve Methodology" })).not.toBeInTheDocument();
  });

  it("explains a missing criterion and can be dismissed", async () => {
    renderWorkspace({ fixCriterionId: "c2" });
    const banner = screen.getByRole("region", { name: "Improve Limitations" });
    expect(banner).toHaveTextContent(/isn't covered by any slide yet/);
    await userEvent.click(within(banner).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("region", { name: "Improve Limitations" })).not.toBeInTheDocument();
  });

  it("disables editing while offline", () => {
    setOnline(false);
    renderWorkspace();
    expect(screen.getByText(/you're offline/i)).toBeInTheDocument();
    expect(screen.getByLabelText("Script for slide 1")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Make conversational" })).toBeDisabled();
  });
});
