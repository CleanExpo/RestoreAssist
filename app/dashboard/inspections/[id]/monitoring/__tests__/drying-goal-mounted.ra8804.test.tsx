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

it("never fills in the last job's category while the next job loads", async () => {
  const next = { ...report, inspectionId: "job-2", affectedAreas: [{ ...report.affectedAreas[0], category: "Category 3" }] };
  let answer = () => {};
  vi.stubGlobal("fetch", async (url: string) => {
    if (!url.endsWith("/monitoring-report")) return Response.json({ dryingGoal: null });
    if (url.includes("job-1")) return Response.json({ report });
    await new Promise<void>((resolve) => (answer = resolve));
    return Response.json({ report: next });
  });
  const page = (id: string) => {
    const params = Promise.resolve({ id });
    return (
      <Suspense fallback={null}>
        <MonitoringPage params={params} />
      </Suspense>
    );
  };
  let view!: ReturnType<typeof render>;
  await act(async () => void (view = render(page("job-1"))));
  expect(await screen.findByLabelText("Water category")).toHaveProperty("value", "Category 1");
  await act(async () => view.rerender(page("job-2")));
  expect(screen.queryByLabelText("Water category")).toBeNull();
  await act(async () => answer());
  expect(await screen.findByLabelText("Water category")).toHaveProperty("value", "Category 3");
});
