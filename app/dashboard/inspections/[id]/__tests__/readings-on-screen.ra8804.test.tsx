// @vitest-environment jsdom
/**
 * RA-8509 / RA-8804: what the job page does with its readings, on the real page:
 * what the map is judged on, and what a delete that fails puts back. The page's
 * other panels are stand-ins, as in add-area-deep-link.ra8388.test.tsx.
 */
import "@testing-library/jest-dom/vitest";
import { Suspense } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const stable = vi.hoisted(() => ({
  router: { push: () => {}, replace: () => {}, refresh: () => {}, back: () => {} },
  session: { data: { user: { id: "user_1", role: "USER" } } },
  nothing: () => null,
}));

vi.mock("react-hot-toast", () => ({
  default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => stable.router }));
vi.mock("next-auth/react", () => ({ useSession: () => stable.session }));
vi.mock("next/dynamic", () => ({ default: () => stable.nothing }));
vi.mock("@/components/ConfirmDialog", () => ({
  useConfirmDialog: () => ({ ask: vi.fn(), Mount: stable.nothing }),
}));

vi.mock("@/components/pricing/BlockedPricingNotice", () => ({ BlockedPricingNotice: stable.nothing }));
vi.mock("@/components/dashboard/DetailLoadErrorPanel", () => ({
  DetailLoadErrorPanel: () => <p>stub: the job did not load</p>,
}));
vi.mock("@/components/inspection/AssignTechnician", () => ({ AssignTechnician: stable.nothing }));
vi.mock("@/components/attestation/EngagementLicenceModal", () => ({ EngagementLicenceModal: stable.nothing }));
// The map's own test covers how it draws. This prints how it is given to judge.
vi.mock("@/components/inspection/MoistureMappingCanvas", async () => {
  const { judgeScreenReadings, verdictText } = await import("@/lib/moisture/judged-readings");
  type Given = Parameters<typeof judgeScreenReadings>[0];
  return {
    default: ({ readings, materialTargets, settled }: { readings: Given; materialTargets?: unknown; settled?: boolean }) => (
      <ul aria-label="map">
        {judgeScreenReadings(readings, materialTargets, settled).readings.map((r) => (
          <li key={r.row.id}>{`${r.row.location}: ${verdictText(r)}`}</li>
        ))}
      </ul>
    ),
  };
});
vi.mock("@/components/nir-pilot-survey", () => ({ NirPilotSurvey: stable.nothing }));
vi.mock("@/components/mobile/MobileNav", () => ({ MobileNav: stable.nothing }));
vi.mock("@/components/inspection/CapturePhotoFab", () => ({ CapturePhotoFab: stable.nothing }));
vi.mock("@/components/inspection/InspectionPhotoUploadControl", () => ({ InspectionPhotoUploadControl: stable.nothing }));
vi.mock("@/components/inspection/EvidenceQueueRecovery", () => ({ EvidenceQueueRecovery: stable.nothing }));
vi.mock("@/components/inspection/InspectionEvidenceReadinessPanel", () => ({ default: stable.nothing }));
vi.mock("@/components/inspection/HandoverPackagePanel", () => ({ default: stable.nothing }));
vi.mock("@/components/inspection/MakeSafeChecklist", () => ({ MakeSafeChecklist: stable.nothing }));
vi.mock("@/components/inspection/ClaimContextBanner", () => ({ ClaimContextBanner: stable.nothing }));
vi.mock("@/components/inspection/JobAppointmentsPanel", () => ({ JobAppointmentsPanel: stable.nothing }));
vi.mock("@/components/inspection/FieldAssistPanel", () => ({ FieldAssistPanel: stable.nothing }));
vi.mock("@/components/inspection/InspectionWorkflowStrip", () => ({ InspectionWorkflowStrip: stable.nothing }));
vi.mock("@/components/inspection/InspectionWorkspaceLinks", () => ({ InspectionWorkspaceLinks: stable.nothing }));
vi.mock("@/components/inspection/InspectionJourneyGuide", () => ({ InspectionJourneyGuide: stable.nothing }));
vi.mock("@/components/inspection/SketchRoomCoveragePanel", () => ({ SketchRoomCoveragePanel: stable.nothing }));
vi.mock("@/components/inspection/SketchMeasurementChecklistLoader", () => ({ SketchMeasurementChecklistLoader: stable.nothing }));
vi.mock("@/components/inspection/FloorPlanFieldGuide", () => ({ FloorPlanFieldGuide: stable.nothing }));
vi.mock("@/components/inspection/EnvironmentalSummary", () => ({ default: stable.nothing }));
vi.mock("@/components/inspection/InspectionSignOff", () => ({ default: stable.nothing }));
vi.mock("@/components/inspections/field-evidence-checklist-panel", () => ({ FieldEvidenceChecklistPanel: stable.nothing }));
vi.mock("@/components/inspection/GroupReadingsPanel", () => ({ GroupReadingsPanel: stable.nothing }));
vi.mock("@/components/inspection/MeterPhotoCapture", () => ({ MeterPhotoCapture: stable.nothing }));
vi.mock("@/components/inspection/InsurerProfilePanel", () => ({ InsurerProfilePanel: stable.nothing }));
vi.mock("@/components/live-teacher/VoiceAssistant", () => ({ VoiceAssistant: stable.nothing }));
vi.mock("@/components/live-teacher/InspectionSidekick", () => ({ InspectionSidekick: stable.nothing }));

const queued = vi.hoisted(() => ({ count: 0 as number | null, failed: false }));
vi.mock("@/lib/offline/use-queued-readings", () => ({ useQueuedReadings: () => ({ ...queued }) }));

import { SYNC_QUEUE_CHANGED_EVENT } from "@/lib/offline/sync-status-event";
import InspectionDetailPage from "../page";

const JOB_ID = "insp_1";

const inspection = {
  id: JOB_ID,
  inspectionNumber: "NIR-TEST-1",
  propertyAddress: "1 Test St",
  propertyPostcode: "4000",
  technicianName: "Test Technician",
  technicianId: "user_1",
  userId: "user_1",
  status: "DRAFT",
  inspectionDate: "2026-11-16T00:00:00.000Z",
  createdAt: "2026-11-16T00:00:00.000Z",
  submittedAt: null,
  processedAt: null,
  signedAt: null,
  signedByName: null,
  claimType: "WATER_DAMAGE",
  completedAt: null,
  closeSummary: null,
  closePackageStorageKey: null,
  handoverCompletedAt: null,
  handoverPackageStorageKey: null,
  pulseEnabled: false,
  reportId: null,
  clientId: null,
  environmentalData: null,
  moistureReadings: [],
  affectedAreas: [],
  scopeItems: [],
  classifications: [],
  costEstimates: [],
  photos: [],
  auditLogs: [],
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const reading = (id: string, location: string, moistureLevel: number, isBaseline = false) => ({
  id, location, moistureLevel, isBaseline, surfaceType: "timber", depth: "Surface", unit: "WME", notes: null,
  sketchRoomId: null, mapX: null, mapY: null, isMonitoringPoint: false, invalidatedAt: null,
  recordedAt: "2026-12-01T00:00:00.000Z", createdAt: "2026-12-01T00:00:00.000Z",
});

/** `onDelete` answers the DELETE of a reading; `done` removes it on the server first. */
async function openPage(
  tab: string,
  onDelete: (done: () => void) => Promise<Response> = async () => json({}),
  { onAdd, onLoad, rows }: {
    onAdd?: (saved: () => void) => Response;
    /** May hold the load; its answer is what the server had when it was asked. */
    onLoad?: (n: number) => void | Promise<void>;
    rows?: ReturnType<typeof reading>[];
  } = {},
) {
  let loads = 0;
  window.history.replaceState({}, "", `/dashboard/inspections/${JOB_ID}?tab=${tab}`);
  // What the server holds.
  let moistureReadings = rows ?? [reading("ref", "Study", 12, true), reading("hall", "Hall", 15), reading("den", "Den", 11)];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    if (init.method === "DELETE") {
      const done = () => {
        moistureReadings = moistureReadings.filter((r) => !String(url).endsWith(`/${r.id}`));
      };
      const answer = await onDelete(done);
      if (answer.ok) done();
      return answer;
    }
    if (init.method === "POST" && String(url).endsWith("/moisture")) {
      const late = reading("late", "Attic", 14);
      const save = () => void moistureReadings.push(late);
      if (onAdd) return onAdd(save);
      save();
      return json({ moistureReading: late });
    }
    const theJob = String(url).endsWith(`/api/inspections/${JOB_ID}`);
    if (!theJob) return json({});
    const answer = json({ inspection: { ...inspection, claimType: "WATER", moistureReadings } });
    await onLoad?.((loads += 1));
    return answer;
  }));
  await act(async () => {
    render(
      <Suspense fallback={null}>
        <InspectionDetailPage params={Promise.resolve({ id: JOB_ID })} />
      </Suspense>,
    );
  });
  await screen.findByText("NIR-TEST-1", { exact: false });
}

afterEach(() => {
  Object.assign(queued, { count: 0, failed: false });
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});

it("the map holds a reading to the job's reference, not the looser guide", async () => {
  await openPage("moisture-map");
  const map = await screen.findByRole("list", { name: "map" });
  // 15 is under timber's guide of 19 and over the reference of 12.
  expect(map).toHaveTextContent("Hall: Above goal (reference \u226412% WME)");
  expect(map).toHaveTextContent("Den: At goal");
  expect(map).toHaveTextContent("Study: Reference reading");
});

describe("a delete that fails", () => {
  const listed = () =>
    screen.getAllByRole("button", { name: /^Delete moisture reading for / })
      .map((b) => b.getAttribute("aria-label")!.replace("Delete moisture reading for ", ""));

  it.each([
    ["the server refuses it", () => json({ error: "Down" }, 500)],
    ["the signal drops", () => { throw new TypeError("Failed to fetch"); }],
  ])("puts back only that reading when %s, beside one added meanwhile", async (_why, answer) => {
    let settle!: () => void;
    const held = new Promise<void>((resolve) => (settle = resolve));
    await openPage("moisture", async () => {
      await held;
      return answer();
    }, {
      // The check that follows can't get through, so only the page can put it back.
      onLoad: (n) => {
        if (n > 1) throw new TypeError("Failed to fetch");
      },
    });
    await waitFor(() => expect(listed()).toEqual(["Study", "Hall", "Den"]));

    fireEvent.click(screen.getByRole("button", { name: "Delete moisture reading for Hall" }));
    expect(listed()).toEqual(["Study", "Den"]);

    fireEvent.click(screen.getByRole("button", { name: "Add Reading" }));
    fireEvent.change(screen.getByPlaceholderText("e.g. Living Room Wall"), { target: { value: "Attic" } });
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "14" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Add Reading" }).at(-1)!);
    await waitFor(() => expect(listed()).toEqual(["Study", "Den", "Attic"]));

    await act(async () => settle());
    await waitFor(() => expect([...listed()].sort()).toEqual(["Attic", "Den", "Hall", "Study"]));
  });
});

describe("a save or a delete whose answer is lost", () => {
  const headline = async () => {
    fireEvent.click(screen.getByRole("tab", { name: /Overview/ }));
    return (await screen.findByText(/at goal now|Checking the latest|Not known\./)).textContent;
  };
  const addAttic = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Add Reading" }));
    fireEvent.change(screen.getByPlaceholderText("e.g. Living Room Wall"), { target: { value: "Attic" } });
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "14" } });
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "Add Reading" }).at(-1)!);
    });
  };
  const lost = (save: () => void) => {
    save();
    throw new TypeError("Failed to fetch");
  };

  it("counts the wet reading the server did save", async () => {
    await openPage("moisture", undefined, { onAdd: lost });
    await addAttic();
    expect(await headline()).toBe("1 of 3 points at goal now");
  });

  it("says nothing about the job until a save that lands late shows up", async () => {
    let land!: () => void;
    await openPage("moisture", undefined, {
      onAdd: (save) => {
        land = save;
        throw new TypeError("Failed to fetch");
      },
    });
    await addAttic();
    // The list was read, but before the server had saved it.
    expect(await headline()).toBe("Checking the latest readings…");
    land();
    await act(async () => void window.dispatchEvent(new Event("focus")));
    await waitFor(async () => expect(await headline()).toBe("1 of 3 points at goal now"));
  });

  it("counts a wet reading this device has just sent", async () => {
    const rows = [reading("ref", "Study", 12, true), reading("hall", "Hall", 10)];
    await openPage("moisture", undefined, { rows });
    expect(await headline()).toBe("1 of 1 point at goal now");
    rows.push(reading("sent", "Kitchen", 30));
    await act(async () => void window.dispatchEvent(new Event(SYNC_QUEUE_CHANGED_EVENT)));
    await waitFor(async () => expect(await headline()).toBe("1 of 2 points at goal now"));
  });

  it("says nothing about the job while it can't check", async () => {
    const offline = (n: number) => {
      if (n > 1) throw new TypeError("Failed to fetch");
    };
    await openPage("moisture", undefined, { onAdd: lost, onLoad: offline });
    await addAttic();
    expect(await headline()).toMatch(/^Not known\./);
  });

  const hall = [
    reading("ref", "Study", 12, true),
    { ...reading("wet", "Hall", 30), recordedAt: "2026-12-01T00:00:00.000Z" },
    { ...reading("dry", "Hall", 9), recordedAt: "2026-12-02T00:00:00.000Z" },
  ];
  const deleteAt = async (index: number) => {
    const buttons = await screen.findAllByRole("button", { name: "Delete moisture reading for Hall" });
    await act(async () => void fireEvent.click(buttons[index]));
  };
  const gone = async (done: () => void) => {
    done();
    throw new TypeError("Failed to fetch");
  };

  it("goes back to the wet visit when the dry one was deleted after all", async () => {
    await openPage("moisture", gone, { rows: hall });
    await deleteAt(1);
    expect(await headline()).toBe("0 of 1 point at goal now");
  });

  it("calls nothing dry, on any tab, when it can't find out whether the dry visit is gone", async () => {
    const offline = (n: number) => {
      if (n > 1) throw new TypeError("Failed to fetch");
    };
    await openPage("moisture", gone, { rows: hall, onLoad: offline });
    expect(screen.getAllByText(/^At goal/)).toHaveLength(1);
    await deleteAt(1);
    expect(screen.queryByText(/^At goal/)).toBeNull();
    expect(screen.getByText("Not known until the latest readings are checked")).toBeInTheDocument();
    expect(await headline()).toMatch(/^Not known\./);
    fireEvent.click(screen.getByRole("tab", { name: "More sections" }));
    fireEvent.click(screen.getByRole("tab", { name: /Moisture Map/ }));
    expect(await screen.findByRole("list", { name: "map" })).not.toHaveTextContent("At goal");
  });

  it("calls nothing dry while a wet point's deletion is still on its way", async () => {
    let settle!: () => void;
    const held = new Promise<void>((resolve) => (settle = resolve));
    const rows = [hall[0], reading("den", "Den", 9), hall[1]];
    await openPage("moisture", async () => (await held, json({ error: "Down" }, 500)), { rows });
    await deleteAt(0);
    expect(await headline()).toBe("Checking the latest readings…");
    await act(async () => settle());
    await waitFor(async () => expect(await headline()).toBe("1 of 2 points at goal now"));
  });

  it("an older check that answers late never replaces a newer one", async () => {
    let release!: () => void;
    const first = new Promise<void>((resolve) => (release = resolve));
    let loads = 0;
    await openPage("moisture", gone, {
      rows: [hall[0], reading("den", "Den", 9), ...hall.slice(1)],
      onLoad: async (n) => {
        loads = n;
        if (n === 2) await first;
      },
    });
    await deleteAt(1);
    await waitFor(() => expect(loads).toBe(2));
    await deleteAt(0);
    await waitFor(() => expect(loads).toBe(3));
    await act(async () => release());
    expect(await headline()).toBe("1 of 1 point at goal now");
  });

  it.each([
    [{ count: 1 }, /^Not known\. Some readings are still on this device/],
    [{ count: null }, /^Checking the latest/],
    [{ count: null, failed: true }, /^Not known\./],
  ])("calls nothing dry with readings waiting on the device: %j", async (waiting, text) => {
    Object.assign(queued, waiting);
    await openPage("moisture");
    expect(screen.queryByText(/^At goal/)).toBeNull();
    expect(await headline()).toMatch(text);
  });
});
