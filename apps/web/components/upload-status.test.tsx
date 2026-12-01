import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { UploadState } from "@/lib/recording/uploader";

vi.mock("@/lib/recording/actions", () => ({}));
vi.mock("@/app/projects/[id]/rehearse/actions", () => ({}));
vi.mock("@/lib/supabase/client", () => ({}));

import { UploadCards } from "./upload-status";

const base: UploadState = {
  sessionId: "s1",
  projectId: "p1",
  phase: "uploading",
  pendingBytes: 12 * 1024 * 1024,
  sentBytes: 0,
  recording: false,
};

describe("UploadCards", () => {
  it("shows nothing when there is nothing to upload", () => {
    const { container } = render(<UploadCards uploads={[]} onDismiss={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows progress while uploading", () => {
    render(<UploadCards uploads={[base]} onDismiss={() => {}} />);
    expect(screen.getByRole("status")).toHaveTextContent("Uploading your rehearsal");
    expect(screen.getByRole("status")).toHaveTextContent("12 MB left");
  });

  it("reassures that the recording is safe while offline", () => {
    render(<UploadCards uploads={[{ ...base, phase: "offline" }]} onDismiss={() => {}} />);
    expect(screen.getByText("Waiting for your connection")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("safe on this device");
  });

  it("offers a retry after repeated failures", async () => {
    const onRetry = vi.fn();
    render(
      <UploadCards
        uploads={[{ ...base, phase: "error" }]}
        onDismiss={() => {}}
        onRetry={onRetry}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Try again now" }));
    expect(onRetry).toHaveBeenCalledWith("s1");
  });

  it("says when the upload is done and can be dismissed", async () => {
    const onDismiss = vi.fn();
    render(<UploadCards uploads={[{ ...base, phase: "done" }]} onDismiss={onDismiss} />);
    expect(screen.getByText("Rehearsal uploaded")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledWith("s1");
  });
});
