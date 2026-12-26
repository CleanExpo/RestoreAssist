// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ClientPortalLiveHub } from "../ClientPortalLiveHub";
import { NOT_ASSESSED_ESTIMATE_LABEL } from "@/lib/portal/drying-timeline";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// RA-9240: the homeowner is told an area is not assessed, never that it is on track.
it("names an area nobody could assess on the homeowner portal", async () => {
  const feed = {
    currentStep: "Scope prepared",
    progressPct: 40,
    steps: [],
    pendingApprovals: [],
    reportReady: false,
    dryingTimeline: [
      {
        areaId: "a1",
        areaLabel: "Bathroom",
        status: "not-assessed",
        estimateLabel: NOT_ASSESSED_ESTIMATE_LABEL,
      },
    ],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ data: feed }), { status: 200 })),
  );
  render(<ClientPortalLiveHub token="tok" />);
  expect(await screen.findByText("Not assessed yet")).toBeInTheDocument();
  expect(screen.getByText(NOT_ASSESSED_ESTIMATE_LABEL)).toBeInTheDocument();
  expect(screen.queryByText("On track")).not.toBeInTheDocument();
});
