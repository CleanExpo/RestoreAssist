// @vitest-environment jsdom
/** RA-8804: the drying goal panel is on the Monitoring page, with readings or without. */
import { Suspense } from "react";
import { act, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/components/inspection/MeterPhotoCapture", () => ({ MeterPhotoCapture: () => null }));

import MonitoringPage from "../page";

afterEach(() => vi.unstubAllGlobals());

it("offers to start the drying goal", async () => {
  const report = {
    inspectionId: "job-1",
    inspectionNumber: "NIR-1",
    propertyAddress: "1 Test St",
    technicianName: null,
    inspectionDate: null,
    iicrcReference: "Drying goal",
    affectedAreas: [{ roomZoneId: "a", category: "Category 1", class: "Class 2", affectedSquareFootage: 1 }],
    totalDaysMonitored: 0,
    currentAvgMoisture: null,
    overallDryingStatus: "NO_DATA",
    dailyLogs: [],
  };
  vi.stubGlobal("fetch", async (url: string) =>
    Response.json(url.endsWith("/monitoring-report") ? { report } : { dryingGoal: null }),
  );
  await act(async () => {
    render(
      <Suspense fallback={null}>
        <MonitoringPage params={Promise.resolve({ id: "job-1" })} />
      </Suspense>,
    );
  });
  expect(await screen.findByRole("button", { name: "Start drying goal" })).toBeTruthy();
});
