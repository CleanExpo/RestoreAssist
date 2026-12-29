// @vitest-environment jsdom
/** RA-8804: the drying goal panel is on the Monitoring page, with readings or without. */
import { Suspense } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/components/inspection/MeterPhotoCapture", () => ({ MeterPhotoCapture: () => null }));

const queued = vi.hoisted(() => ({ count: 0 as number | null, failed: false }));
vi.mock("@/lib/offline/use-queued-readings", () => ({
  useQueuedReadings: () => ({ ...queued, look: async () => queued.count }),
}));

import MonitoringPage from "../page";

// The charts need a real browser's layout and are tested on their own.
vi.mock("@/components/inspection/MoistureTrendChart", () => ({ default: () => <p data-testid="chart" /> }));
vi.mock("@/components/inspection/DryingProgressChart", () => ({ default: () => <p data-testid="chart" /> }));

afterEach(() => {
  Object.assign(queued, { count: 0, failed: false });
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

it("loads the log again before offering a sign-off on readings added elsewhere", async () => {
  const log = (location: string) => ({
    date: "2026-12-20",
    readings: [{ id: location, location, surfaceType: "timber", moistureLevel: 10, depth: "Surface", target: 12, aboveTarget: false, notes: null, recordedAt: "2026-12-20T00:00:00.000Z" }],
    readingCount: 1,
    moisture: [],
    aboveTargetCount: 0,
    dryingStatus: "ACHIEVED",
    statusReason: "",
  });
  let version = "v1";
  let logFails = false;
  let held: Promise<void> | null = null;
  vi.stubGlobal("fetch", async (url: string) => {
    if (!url.endsWith("/monitoring-report")) {
      return Response.json({
        dryingGoal: {
          targetCategory: "Category 1",
          targetClass: "Class 2",
          startedAt: "2026-12-19T00:00:00.000Z",
          goalAchieved: false,
          evidenceVersion: version,
          evidence: [],
        },
      });
    }
    await held;
    if (logFails) return Response.json({ error: "Down" }, { status: 500 });
    const dailyLogs = [log(version === "v1" ? "Hall" : "Kitchen")];
    return Response.json({ report: { ...report, currentMoisture: [{ scale: "WME", average: 15, highest: 15 }], overallDryingStatus: "ACHIEVED", dailyLogs, evidenceVersion: version } });
  });
  await show();
  expect(screen.getByText("All points at goal")).toBeTruthy();
  expect(screen.getByText("15% WME")).toBeTruthy();
  expect(screen.getByText("Day's readings at goal")).toBeTruthy();

  version = "v2";
  logFails = true;
  let arrive!: () => void;
  held = new Promise((resolve) => (arrive = resolve));
  fireEvent.focus(window);
  // While the newer log is on its way, the old one is history already.
  await screen.findAllByText("Checking the latest readings…");
  expect(screen.queryByTestId("chart")).toBeNull();
  expect(screen.queryByText("Day's readings at goal")).toBeNull();
  arrive();
  await screen.findByText(/latest readings could not be loaded/);
  expect(screen.getByText("Hall")).toBeTruthy();
  // The old log stays as history. Nothing on the page says the job is dry now.
  expect(screen.queryByText("All points at goal")).toBeNull();
  expect(screen.queryByText("15% WME")).toBeNull();
  expect(screen.queryByTestId("chart")).toBeNull();
  fireEvent.click(await screen.findByRole("checkbox"));
  expect(await screen.findByRole("button", { name: "Certify drying" })).toHaveProperty("disabled", true);

  logFails = false;
  fireEvent.click(await screen.findByRole("button", { name: "Show the latest readings" }));
  await screen.findByText("Kitchen");
  expect(screen.getByText("All points at goal")).toBeTruthy();
  expect(screen.getAllByTestId("chart")).toHaveLength(2);
  fireEvent.click(await screen.findByRole("checkbox"));
  expect(await screen.findByRole("button", { name: "Certify drying" })).toHaveProperty("disabled", false);
});

it("an older load that fails late leaves no warning over the newer log", async () => {
  let failLate: (() => void) | undefined;
  let logs = 0;
  let version = "v1";
  vi.stubGlobal("fetch", async (url: string) => {
    if (!url.endsWith("/monitoring-report")) {
      return Response.json({ dryingGoal: { startedAt: "2026-12-19T00:00:00.000Z", goalAchieved: false, evidenceVersion: version, evidence: [] } });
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

it("a first load that fails can be tried again without leaving the page", async () => {
  let down = true;
  let release: () => void = () => {};
  vi.stubGlobal("fetch", async (url: string) => {
    if (!url.endsWith("/monitoring-report")) return Response.json({ dryingGoal: null });
    if (down) return Response.json({ error: "Down" }, { status: 503 });
    await new Promise<void>((resolve) => (release = resolve));
    return Response.json({ report });
  });
  await show();
  down = false;
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  // Nothing to press twice while it loads.
  await waitFor(() => expect(screen.queryByRole("button", { name: "Try again" })).toBeNull());
  await act(async () => release());
  expect(await screen.findByText("Daily Drying Monitoring Report")).toBeTruthy();
});

it("shows each meter scale's figures, and a reading its reference can't judge", async () => {
  const row = (id: string, moistureLevel: number, unit: string, notCompared: string | null) => ({
    id, location: id, surfaceType: "timber", moistureLevel, unit, notCompared, depth: "Surface",
    target: notCompared ? null : 19, aboveTarget: false, notes: null, recordedAt: "2026-12-20T00:00:00.000Z",
  });
  const moisture = [
    { scale: "WME", average: 23, highest: 25 },
    { scale: "% MC", average: 15, highest: 15.5 },
    { scale: null, average: 9, highest: 9.5 },
  ];
  const dailyLogs = [{
    date: "2026-12-20", readings: [row("Hall", 10, "WME", null), row("Den", 14, "PERCENT_MC", "Needs a matching reference")],
    readingCount: 2, moisture, aboveTargetCount: 0, dryingStatus: "UNRESOLVED", statusReason: "",
  }];
  vi.stubGlobal("fetch", async (url: string) =>
    Response.json(
      url.endsWith("/monitoring-report")
        ? { report: { ...report, currentMoisture: moisture, overallDryingStatus: "UNRESOLVED", dailyLogs } }
        : { dryingGoal: null },
    ),
  );
  await show();
  expect(screen.getAllByText("23% WME")).toHaveLength(2);
  expect(screen.getByText("25% WME")).toBeTruthy();
  expect(screen.getByText("15.5% MC")).toBeTruthy();
  expect(screen.getAllByText("meter scale not recorded")).toHaveLength(3);
  expect(screen.getAllByText("Can't compare yet")).toHaveLength(2);
  expect(screen.getByText("Needs a matching reference")).toBeTruthy();
  expect(screen.queryByText(/at goal/)).toBeNull();
});

it.each([
  [{ count: 1 }, "Not known. Some readings may still be on this device."],
  [{ count: null, failed: true }, "Not known. Some readings may still be on this device."],
  [{ count: null }, "Checking the latest readings…"],
])("doesn't say every point is at goal with a reading waiting on the device: %j", async (waiting, text) => {
  Object.assign(queued, waiting);
  vi.stubGlobal("fetch", async (url: string) =>
    Response.json(
      url.endsWith("/monitoring-report")
        ? { report: { ...report, overallDryingStatus: "ACHIEVED" } }
        : { dryingGoal: null },
    ),
  );
  await show();
  expect(screen.queryByText("All points at goal")).toBeNull();
  expect(screen.getByText(text)).toBeTruthy();
});

it("draws no chart while a reading waits on the device", async () => {
  const reading = { id: "a", location: "Hall", surfaceType: "timber", moistureLevel: 10, unit: "WME", status: "dry" };
  const log = { date: "2026-12-01", readings: [reading], dryingStatus: "ACHIEVED", statusReason: "", aboveTargetCount: 0, moisture: [], equipment: [] };
  vi.stubGlobal("fetch", async (url: string) =>
    Response.json(url.endsWith("/monitoring-report") ? { report: { ...report, dailyLogs: [log] } } : { dryingGoal: null }),
  );
  await show();
  expect(screen.getAllByTestId("chart")).toHaveLength(2);
  cleanup();
  queued.count = 1;
  await show();
  expect(screen.queryByTestId("chart")).toBeNull();
  expect(screen.getByText(/charts are hidden because/)).toBeTruthy();
});
