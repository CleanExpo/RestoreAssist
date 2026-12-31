// @vitest-environment jsdom
/** RA-8804: the drying goal panel is on the Monitoring page, for a job with no readings yet. */
import { Suspense } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/components/inspection/MeterPhotoCapture", () => ({ MeterPhotoCapture: () => null }));

vi.mock("@/lib/offline/use-queued-readings", () => ({
  useQueuedReadings: () => ({ count: 0, failed: false, look: async () => 0 }),
}));

import MonitoringPage from "../page";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const report = {
  inspectionId: "job-1",
  inspectionNumber: "NIR-1",
  propertyAddress: "1 Test St",
  technicianName: null,
  inspectionDate: null,
  iicrcReference: "Drying goal",
  affectedAreas: [{ roomZoneId: "a", category: "Category 1", class: "Class 2", affectedSquareFootage: 1 }],
  totalDaysMonitored: 0,
  currentMoisture: [],
  overallDryingStatus: "NO_DATA",
  dailyLogs: [],
};

async function show() {
  await act(async () => {
    render(
      <Suspense fallback={null}>
        <MonitoringPage params={Promise.resolve({ id: "job-1" })} />
      </Suspense>,
    );
  });
}

it("offers to start the drying goal", async () => {
  vi.stubGlobal("fetch", async (url: string) =>
    Response.json(url.endsWith("/monitoring-report") ? { report } : { dryingGoal: null }),
  );
  await show();
  expect(await screen.findByRole("button", { name: "Start drying goal" })).toBeTruthy();
});

it("fills in the category and class from the job's areas", async () => {
  vi.stubGlobal("fetch", async (url: string) =>
    Response.json(url.endsWith("/monitoring-report") ? { report } : { dryingGoal: null }),
  );
  await show();
  expect(await screen.findByLabelText("Water category")).toHaveProperty("value", "Category 1");
  expect(screen.getByLabelText("Drying class")).toHaveProperty("value", "Class 2");
});
