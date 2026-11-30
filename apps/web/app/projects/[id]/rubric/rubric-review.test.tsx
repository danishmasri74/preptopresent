import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReviewCriterion } from "@/lib/rubrics";

const push = vi.fn();
const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh }) }));

const saveRubric = vi.fn();
const recheckCoverage = vi.fn();
vi.mock("@/app/projects/actions", () => ({
  saveRubric: (input: unknown) => saveRubric(input),
  recheckCoverage: (input: unknown) => recheckCoverage(input),
}));

import { RubricReview } from "./rubric-review";

const projectId = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const rubricId = "9b2c1f00-0000-4000-8000-000000000001";

const criteria: ReviewCriterion[] = [
  {
    id: "c1",
    position: 1,
    name: "Methodology",
    weight: 60,
    description: "Justifies the method.",
    coverage: "covered",
    coverage_slides: [4, 5],
    coverage_note: null,
  },
  {
    id: "c2",
    position: 2,
    name: "Results",
    weight: 50,
    description: "",
    coverage: "partial",
    coverage_slides: [8],
    coverage_note: "No evaluation against objectives.",
  },
];

function renderReview(overrides: Partial<Parameters<typeof RubricReview>[0]> = {}) {
  return render(
    <RubricReview
      projectId={projectId}
      rubricId={rubricId}
      source="fyp-rubric.pdf"
      criteria={criteria}
      coverageStatus="done"
      hasSlides
      confirmed={false}
      testMode={false}
      hasScript={false}
      {...overrides}
    />,
  );
}

function setOnline(value: boolean) {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });
}

describe("RubricReview", () => {
  beforeEach(() => {
    push.mockReset();
    refresh.mockReset();
    saveRubric.mockReset();
    recheckCoverage.mockReset();
    setOnline(true);
  });

  it("shows the criteria with coverage and blocks confirming when weights aren't 100%", () => {
    renderReview();
    expect(screen.getByRole("heading", { name: "Check your rubric" })).toBeInTheDocument();
    expect(screen.getByLabelText("Criterion 1 name")).toHaveValue("Methodology");
    expect(screen.getByText("Well covered · slides 4–5")).toBeInTheDocument();
    expect(
      screen.getByText("Partly covered · slide 8. No evaluation against objectives."),
    ).toBeInTheDocument();
    expect(screen.getByText("Total 110%")).toBeInTheDocument();
    expect(screen.getByText(/add up to 110% now/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Looks right" })).toBeDisabled();
  });

  it("saves the fixed weights and goes back to the project", async () => {
    saveRubric.mockResolvedValue({ ok: true, data: null });
    renderReview();
    const weight = screen.getByLabelText("Criterion 2 weight, percent");
    await userEvent.clear(weight);
    await userEvent.type(weight, "40");
    expect(screen.getByText("Total 100%")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Looks right" }));
    expect(saveRubric).toHaveBeenCalledWith({
      projectId,
      rubricId,
      criteria: [
        { id: "c1", name: "Methodology", weight: 60, description: "Justifies the method." },
        { id: "c2", name: "Results", weight: 40, description: "" },
      ],
    });
    expect(push).toHaveBeenCalledWith(`/projects/${projectId}`);
  });

  it("shows a save error and stays on the page", async () => {
    saveRubric.mockResolvedValue({ ok: false, message: "We couldn't save your rubric." });
    renderReview({ criteria: [criteria[0], { ...criteria[1], weight: 40 }] });
    await userEvent.click(screen.getByRole("button", { name: "Looks right" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't save your rubric.");
    expect(push).not.toHaveBeenCalled();
  });

  it("adds and removes criteria, and marks reworded ones for a new check", async () => {
    renderReview();
    await userEvent.click(screen.getByRole("button", { name: "Remove Results" }));
    expect(screen.queryByDisplayValue("Results")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "+ Add criterion" }));
    const name = screen.getByLabelText("Criterion 2 name");
    await userEvent.type(name, "Limitations");
    const weight = screen.getByLabelText("Criterion 2 weight, percent");
    await userEvent.clear(weight);
    await userEvent.type(weight, "40");
    expect(screen.getByText("Total 100%")).toBeInTheDocument();
    const rows = screen.getAllByRole("listitem");
    expect(within(rows[1]).getByText(/after you save/)).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText("Criterion 1 name"), " and design");
    expect(within(rows[0]).getByText(/after you save/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Looks right" })).toBeEnabled();
  });

  it("explains coverage states: checking, failed with retry, and no slides", async () => {
    const { unmount } = renderReview({ coverageStatus: "running" });
    expect(screen.getByRole("status")).toHaveTextContent(/checking your slides/i);
    unmount();

    recheckCoverage.mockResolvedValue({ ok: true, data: null });
    const failed = renderReview({ coverageStatus: "failed" });
    await userEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(recheckCoverage).toHaveBeenCalledWith({ projectId, rubricId });
    expect(refresh).toHaveBeenCalled();
    failed.unmount();

    renderReview({ hasSlides: false, coverageStatus: null });
    expect(screen.getByText(/once your slides are uploaded/i)).toBeInTheDocument();
    expect(screen.queryByText(/well covered/i)).not.toBeInTheDocument();
  });

  it("labels test mode and disables saving while offline", () => {
    setOnline(false);
    renderReview({ testMode: true, criteria: [criteria[0], { ...criteria[1], weight: 40 }] });
    expect(screen.getByText(/test mode/i)).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(/offline/i);
    expect(screen.getByRole("button", { name: "Looks right" })).toBeDisabled();
  });

  it("uses 'Save changes' once the rubric is confirmed", () => {
    renderReview({ confirmed: true });
    expect(screen.getByRole("button", { name: "Save changes" })).toBeInTheDocument();
  });

  it("links weak criteria to the prep workspace once a script exists", () => {
    renderReview({
      hasScript: true,
      criteria: [
        criteria[0],
        criteria[1],
        { ...criteria[1], id: "c3", name: "Limits", coverage: "missing", coverage_slides: [] },
      ],
    });
    expect(screen.getByRole("link", { name: "Fix in script" })).toHaveAttribute(
      "href",
      `/projects/${projectId}/prep?slide=8&fix=c2`,
    );
    expect(screen.getByRole("link", { name: "Suggest content" })).toHaveAttribute(
      "href",
      `/projects/${projectId}/prep?fix=c3`,
    );
    expect(screen.getAllByRole("link")).toHaveLength(2); // none for well-covered criteria
  });

  it("sends criteria waiting on placeholders to the slide to fill in", () => {
    renderReview({
      hasScript: true,
      criteria: [
        criteria[0],
        {
          ...criteria[1],
          coverage: "needs_details",
          coverage_slides: [3, 8],
          coverage_note: "Fill in the targets on slide 3.",
        },
      ],
    });
    expect(
      screen.getByText(
        "Covered once you fill in the details · slides 3, 8. Fill in the targets on slide 3.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Fill in details" })).toHaveAttribute(
      "href",
      `/projects/${projectId}/prep?slide=3`,
    );
  });

  it("re-checks once on open when the script changed, and says it reads the script", async () => {
    recheckCoverage.mockResolvedValue({ ok: true, data: null });
    const { rerender } = renderReview({ hasScript: true, recheckOnOpen: true });
    await waitFor(() => expect(recheckCoverage).toHaveBeenCalledWith({ projectId, rubricId }));
    rerender(
      <RubricReview
        projectId={projectId}
        rubricId={rubricId}
        source="fyp-rubric.pdf"
        criteria={criteria}
        coverageStatus="pending"
        hasSlides
        confirmed={false}
        testMode={false}
        hasScript
        recheckOnOpen
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(/checking your slides and script/i);
    expect(recheckCoverage).toHaveBeenCalledTimes(1);
  });

  it("doesn't re-check on open when nothing changed or while offline", () => {
    const { unmount } = renderReview({ hasScript: true });
    unmount();
    setOnline(false);
    renderReview({ hasScript: true, recheckOnOpen: true });
    expect(recheckCoverage).not.toHaveBeenCalled();
  });

  it("hides fix links until there is a script", () => {
    renderReview();
    expect(screen.queryByRole("link", { name: "Fix in script" })).not.toBeInTheDocument();
  });
});
