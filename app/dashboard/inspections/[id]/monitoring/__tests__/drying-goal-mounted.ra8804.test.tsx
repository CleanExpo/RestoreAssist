// @vitest-environment jsdom
/** RA-8804: the drying goal panel is on the Monitoring page, with readings or without. */
import { Suspense } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/components/inspection/MeterPhotoCapture", () => ({ MeterPhotoCapture: () => null }));

import MonitoringPage from "../page";

// The charts need a real browser's layout and are tested on their own.
vi.mock("@/components/inspection/MoistureTrendChart", () => ({ default: () => null }));
vi.mock("@/components/inspection/DryingProgressChart", () => ({ default: () => null }));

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
  currentAvgMoisture: null,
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

it("loads the log again before offering a sign-off on readings added elsewhere", async () => {
  const log = (location: string) => ({
    date: "2026-12-20",
    readings: [{ id: location, location, surfaceType: "timber", moistureLevel: 10, depth: "Surface", target: 12, aboveTarget: false, notes: null, recordedAt: "2026-12-20T00:00:00.000Z" }],
    readingCount: 1,
    avgMoisture: 10,
    maxMoisture: 10,
    aboveTargetCount: 0,
    dryingStatus: "ACHIEVED",
    statusReason: "",
  });
  let version = "v1";
  let logFails = false;
  vi.stubGlobal("fetch", async (url: string) => {
    if (!url.endsWith("/monitoring-report")) {
      return Response.json({
        dryingGoal: {
          targetCategory: "Category 1",
          targetClass: "Class 2",
          startedAt: "2026-12-19T00:00:00.000Z",
          goalAchieved: false,
          evidenceVersion: version,
        },
      });
    }
    if (logFails) return Response.json({ error: "Down" }, { status: 500 });
    const dailyLogs = [log(version === "v1" ? "Hall" : "Kitchen")];
    return Response.json({ report: { ...report, overallDryingStatus: "ACHIEVED", dailyLogs, evidenceVersion: version } });
  });
  await show();
  expect(screen.getByText("All points at goal")).toBeTruthy();
  expect(screen.getByText("Day's readings at goal")).toBeTruthy();

  version = "v2";
  logFails = true;
  fireEvent.focus(window);
  await screen.findByText(/latest readings could not be loaded/);
  expect(screen.getByText("Hall")).toBeTruthy();
  fireEvent.click(await screen.findByRole("checkbox"));
  expect(await screen.findByRole("button", { name: "Certify drying" })).toHaveProperty("disabled", true);

  logFails = false;
  fireEvent.click(await screen.findByRole("button", { name: "Show the latest readings" }));
  await screen.findByText("Kitchen");
  fireEvent.click(await screen.findByRole("checkbox"));
  expect(await screen.findByRole("button", { name: "Certify drying" })).toHaveProperty("disabled", false);
});

it("an older load that fails late leaves no warning over the newer log", async () => {
  let failLate: (() => void) | undefined;
  let logs = 0;
  let version = "v1";
  vi.stubGlobal("fetch", async (url: string) => {
    if (!url.endsWith("/monitoring-report")) {
      return Response.json({ dryingGoal: { startedAt: "2026-12-19T00:00:00.000Z", goalAchieved: false, evidenceVersion: version } });
    }
    logs += 1;
    if (logs === 2) {
      return { ok: false, status: 500, json: () => new Promise((resolve) => (failLate = () => resolve({ error: "Down" }))) };
    }
    return Response.json({ report: { ...report, evidenceVersion: logs === 1 ? "v1" : version } });
  });
  await show();
  version = "v2";
  fireEvent.focus(window);
  await waitFor(() => expect(failLate).toBeDefined());
  fireEvent.click(await screen.findByRole("button", { name: "Show the latest readings" }));
  await waitFor(() => expect(logs).toBe(3));
  await waitFor(() => expect(screen.queryByText(/out of date/)).toBeNull());
  await act(async () => failLate!());
  expect(screen.queryByRole("alert")).toBeNull();
});
