// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

// B23: draft save deleted every moisture and environmental row on the job and
// wrote back only the form's own, so a reading captured on another screen
// after the form opened was erased (Indooroopilly lost its 13.9% reading).
// The server now deletes only rows named in baseIds. This pins the form's side
// of that contract: it names the rows it loaded, sends each row's id, and stops
// naming a removed row once a save has confirmed it gone.

vi.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: { id: "synthetic-owner" } } }) }));
vi.mock("react-hot-toast", () => ({ default: { error: vi.fn(), success: vi.fn() } }));
const canvas = vi.hoisted(() => ({
  move: undefined as undefined | ((points: unknown[]) => void),
  readings: [] as Array<{ id: string }>,
  pins: [] as Array<{ id: string }>,
}));
vi.mock("@/components/inspection/MoistureMappingCanvas", () => ({
  default: (props: { onPointsChange?: (points: unknown[]) => void; readings: Array<{ id: string }>; initialPoints: Array<{ id: string }> }) => {
    if (props.onPointsChange) canvas.move = props.onPointsChange;
    canvas.readings = props.readings;
    canvas.pins = props.initialPoints;
    return null;
  },
}));
const shown = vi.hoisted(() => ({ suggestionAverage: undefined as number | undefined, preview: null as null | { averages: Array<{ average: number }> } }));
vi.mock("@/components/inspection/ClassificationSuggestion", () => ({
  default: (props: { averageMoistureReading?: number }) => {
    shown.suggestionAverage = props.averageMoistureReading;
    return null;
  },
}));
vi.mock("@/lib/forms/classification-preview", async (original) => {
  const actual = await original<typeof import("@/lib/forms/classification-preview")>();
  return {
    ...actual,
    calculateClassificationPreview: (input: Parameters<typeof actual.calculateClassificationPreview>[0]) =>
      (shown.preview = actual.calculateClassificationPreview(input)),
  };
});
vi.mock("@/components/inspection/NIRClaimAssessmentPanel", () => ({ default: () => null }));
vi.mock("@/components/inspection/MakeSafeChecklist", () => ({ MakeSafeChecklist: () => null }));
vi.mock("@/components/inspection/ClaimTypePicker", () => ({ default: () => null }));

import toast from "react-hot-toast";
import NIRTechnicianInputForm from "@/components/NIRTechnicianInputForm";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const reading = (id: string, location: string, moistureLevel: number) => ({
  id, location, surfaceType: "Plasterboard", moistureLevel, depth: "Surface",
  mapX: null, mapY: null, sketchRoomId: null,
});

async function renderLoaded(pointId?: string, roundReadings: object[] = [], affectedAreas: object[] = []) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url.startsWith("/api/inspections?reportId=")) {
      return {
        ok: true,
        json: async () => ({
          inspection: {
            id: "insp-1", claimType: "WATER", propertyAddress: "1 Test St",
            propertyPostcode: "4000", technicianName: "Tech",
            environmentalData: [{
              id: "env-loaded-1", ambientTemperature: 21, humidityLevel: 55, dewPoint: 11.5,
              airCirculation: true, weatherConditions: "Fine", recordedAt: "2026-10-02T01:00:00.000Z",
            }],
            moistureReadings: [
              reading("reading-loaded-a", "Bedroom 4 ceiling", 11.8),
              { ...reading("reading-loaded-b", "Western wall", 13.9), ...(pointId && { pointId }) },
              ...roundReadings,
            ],
            affectedAreas, scopeItems: [], photos: [],
          },
        }),
      };
    }
    return { ok: true, json: async () => ({}) };
  }));
  await act(async () => { render(<NIRTechnicianInputForm reportId="rep-1" />); });
  await screen.findByText("Western wall");
  return calls;
}

async function saveDraft(calls: Array<{ url: string; init?: RequestInit }>, n: number) {
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save Draft" })); });
  const saves = await waitFor(() => {
    const found = calls.filter((call) => call.url.endsWith("/draft-snapshot"));
    if (found.length < n) throw new Error(`expected ${n} draft saves, saw ${found.length}`);
    return found;
  });
  return JSON.parse(String(saves[n - 1].init?.body));
}

describe("NIRTechnicianInputForm draft save names the rows it loaded (B23)", () => {
  it("names both loaded readings, sends only the kept one by id, and keeps the loaded environmental row", async () => {
    const calls = await renderLoaded();
    fireEvent.click(screen.getAllByTitle("Remove reading")[0]);

    const body = await saveDraft(calls, 1);
    expect([...body.baseIds.moistureReadings].sort()).toEqual(["reading-loaded-a", "reading-loaded-b"]);
    expect(body.moistureReadings.map((r: { id: string }) => r.id)).toEqual(["reading-loaded-b"]);
    expect(body.environmentalData.id).toBe("env-loaded-1");
    expect(body.baseIds.environmentalData).toEqual(["env-loaded-1"]);
  });

  it("keeps a return-visit reading when its remove button is pressed, so the draft still saves", async () => {
    const calls = await renderLoaded("point-1");
    fireEvent.click(screen.getAllByTitle("Remove reading")[1]);

    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Western wall was taken on a return visit"), expect.anything());
    expect(screen.getByText("Western wall")).toBeInTheDocument();
    const body = await saveDraft(calls, 1);
    expect(body.moistureReadings.map((r: { id: string }) => r.id)).toEqual(["reading-loaded-a"]);
    expect(body.baseIds.moistureReadings).toEqual(["reading-loaded-a"]); // never named, so never deleted
  });

  it("saves a job with over 500 readings: return-visit readings have their own save", async () => {
    const round = Array.from({ length: 510 }, (_, i) => ({ ...reading(`round-${i}`, "Hallway", 20), pointId: `point-${i % 51}` }));
    const calls = await renderLoaded(undefined, round);
    const body = await saveDraft(calls, 1);
    expect(body.moistureReadings).toHaveLength(2); // the save accepts 500
    expect(body.baseIds.moistureReadings).toEqual(["reading-loaded-a", "reading-loaded-b"]);
    expect(calls.filter((call) => call.init?.method === "PATCH")).toEqual([]); // no pin moved
  });

  it("saves a return-visit reading's moved map pin on its own", async () => {
    const calls = await renderLoaded("point-1");
    await act(async () => canvas.move!([{ id: "reading-loaded-b", x: 100, y: 50 }]));
    await saveDraft(calls, 1);
    await waitFor(() => expect(calls.some((call) => call.init?.method === "PATCH")).toBe(true));
    const patch = calls.find((call) => call.init?.method === "PATCH")!;
    expect(patch.url).toBe("/api/inspections/insp-1/moisture/reading-loaded-b");
    const pin = JSON.parse(String(patch.init?.body));
    expect(pin.mapX).toBeGreaterThan(0);
    expect(pin.mapY).toBeGreaterThan(0);
    await saveDraft(calls, 2);
    expect(calls.filter((call) => call.init?.method === "PATCH")).toHaveLength(1); // once per move
  });

  it("keeps an invalidated return-visit reading off the map, so its pin can't fail the save", async () => {
    const voided = { ...reading("voided", "Hallway", 20), pointId: "point-1", invalidatedAt: "2026-12-01T00:00:00.000Z", mapX: 0.5, mapY: 0.5 };
    const calls = await renderLoaded(undefined, [voided, { ...voided, id: "valid", invalidatedAt: null }]);
    expect(canvas.readings.map((r) => r.id)).toEqual(["reading-loaded-a", "reading-loaded-b", "valid"]);
    expect(canvas.pins.map((p) => p.id)).toEqual(["valid"]);
    await saveDraft(calls, 1);
    expect(calls.filter((call) => call.init?.method === "PATCH")).toEqual([]);
  });

  it("does not let an invalidated return-visit reading block submission over its area", async () => {
    const area = { id: "area-1", roomZoneId: "Bedroom 4", affectedAreaSqm: 12, affectedSquareFootage: 129.17, waterSource: "Clean Water", timeSinceLoss: null, description: "" };
    const unlinked = { ...reading("voided-a", "Bedroom", 20), pointId: "point-1" };
    const linked = { ...reading("voided-b", "Hallway", 20), pointId: "point-2", sketchRoomId: "sr-hall", sketchRoom: { id: "sr-hall", name: "Hallway" } };
    const warnings = () => screen.queryAllByText(/Each drawn room with linked|A location-only moisture reading/);

    await renderLoaded(undefined, [unlinked, linked], [area]);
    expect(warnings()).toHaveLength(2); // both count while they stand
    cleanup();
    const invalidatedAt = "2026-12-01T00:00:00.000Z";
    await renderLoaded(undefined, [{ ...unlinked, invalidatedAt }, { ...linked, invalidatedAt }], [area]);
    expect(warnings()).toHaveLength(0);
  });

  it("leaves an invalidated reading out of the classification preview and the suggested average", async () => {
    const area = { id: "area-1", roomZoneId: "Bedroom 4", affectedAreaSqm: 12, affectedSquareFootage: 129.17, waterSource: "Clean Water", timeSinceLoss: null, description: "" };
    const wrong = { ...reading("wrong", "Bedroom 4 floor", 95), pointId: "point-1" };
    await renderLoaded(undefined, [wrong], [area]);
    expect(shown.preview!.averages[0].average).toBeCloseTo((11.8 + 13.9 + 95) / 3);
    cleanup();
    await renderLoaded(undefined, [{ ...wrong, invalidatedAt: "2026-12-01T00:00:00.000Z" }], [area]);
    expect(shown.preview!.averages[0].average).toBeCloseTo((11.8 + 13.9) / 2);
    expect(shown.suggestionAverage).toBeCloseTo((11.8 + 13.9) / 2);
  });

  it("stops naming a removed reading once a save has confirmed it gone", async () => {
    const calls = await renderLoaded();
    fireEvent.click(screen.getAllByTitle("Remove reading")[0]);
    await saveDraft(calls, 1);

    const second = await saveDraft(calls, 2);
    expect(second.baseIds.moistureReadings).toEqual(["reading-loaded-b"]);
  });
});
