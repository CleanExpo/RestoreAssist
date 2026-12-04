// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

// Slice 1 PR-A: a room typed into the affected-area form but not added used to
// vanish on Save Draft, Review and Submit, because the save sends only the
// rooms already in the list. The 2026-12-04 mock job lost rooms this way. The
// form now stops and asks: add the room, or discard what was typed.

const notification = vi.hoisted(() => Object.assign(vi.fn(), {
  error: vi.fn(), success: vi.fn(), loading: vi.fn(), dismiss: vi.fn(),
}));
const tracked = vi.hoisted(() => ({ calls: 0 }));

vi.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: { id: "synthetic-owner" } } }) }));
vi.mock("react-hot-toast", () => ({ default: notification }));
vi.mock("@/components/inspection/MoistureMappingCanvas", () => ({ default: () => null }));
vi.mock("@/components/inspection/ClassificationSuggestion", () => ({ default: () => null }));
vi.mock("@/components/inspection/NIRClaimAssessmentPanel", () => ({ default: () => null }));
vi.mock("@/components/inspection/MakeSafeChecklist", () => ({ MakeSafeChecklist: () => null }));
vi.mock("@/components/inspection/ClaimTypePicker", () => ({ default: () => null }));
vi.mock("@/lib/offline/draft-save-status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/offline/draft-save-status")>();
  return {
    ...actual,
    // Counts presses that reached the badge-owning save. A stop for the
    // dialog must not reach it, or the badge would record a failed save.
    trackDraftSave: (...args: Parameters<typeof actual.trackDraftSave>) => {
      tracked.calls += 1;
      return actual.trackDraftSave(...args);
    },
  };
});

import NIRTechnicianInputForm from "@/components/NIRTechnicianInputForm";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  sessionStorage.clear();
  tracked.calls = 0;
});

type Call = { url: string; init?: RequestInit };
type DraftBody = {
  affectedAreas: Array<{ id: string; roomZoneId: string; affectedAreaSqm?: number; description?: string }>;
};

async function renderLoaded({ recordedSqm = 10 } = {}) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url.startsWith("/api/user/quick-fill-credits")) {
      return { ok: true, status: 200, json: async () => ({ hasUnlimited: true, creditsRemaining: 0 }) };
    }
    if (url.startsWith("/api/inspections?reportId=")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          inspection: {
            id: "insp-1", claimType: "WATER", propertyAddress: "1 Test St",
            propertyPostcode: "4000", technicianName: "Tech", inspectionDate: "2026-11-01",
            environmentalData: [],
            moistureReadings: [{ id: "reading-1", location: "Kitchen", surfaceType: "Carpet",
              moistureLevel: 40, depth: "Surface", mapX: null, mapY: null }],
            affectedAreas: [{
              id: "area-loaded-1", roomZoneId: "Kitchen", affectedAreaSqm: recordedSqm,
              affectedSquareFootage: 107.6, waterSource: "Clean Water", timeSinceLoss: 4,
              description: "Dimensions: 2m × 5m × 2.4m. Materials: Carpet", height: 2.4,
            }],
            scopeItems: [],
            photos: [{ id: "photo-1", url: "https://example.test/photo-1.jpg" }],
          },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  }));
  await act(async () => { render(<NIRTechnicianInputForm reportId="rep-1" />); });
  await screen.findByRole("button", { name: "Edit Kitchen" });
  return calls;
}

function drafts(calls: Call[]) {
  return calls.filter((call) => call.url === "/api/inspections/insp-1/draft-snapshot");
}

function bodyOf(call: Call): DraftBody {
  return JSON.parse(String(call.init?.body)) as DraftBody;
}

function input(label: string): HTMLInputElement {
  const field = screen.getByText(label).parentElement?.querySelector("input");
  if (!field) throw new Error(`Missing input: ${label}`);
  return field;
}

/** Types a complete Bedroom 4 into the area form without pressing Add Area. */
function typeBedroom({ withMaterial = true } = {}) {
  const type = screen.getByText("Room Type").parentElement?.querySelector("select");
  if (!type) throw new Error("Missing room type picker");
  fireEvent.change(type, { target: { value: "Bedroom" } });
  fireEvent.change(input("Room name or number"), { target: { value: "4" } });
  fireEvent.change(input("Length (m)"), { target: { value: "4" } });
  fireEvent.change(input("Width (m)"), { target: { value: "3" } });
  if (withMaterial) fireEvent.click(screen.getByLabelText("Carpet"));
}

async function pressSaveDraft() {
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save Draft" })); });
}

async function unaddedDialog() {
  return screen.findByRole("dialog", { name: "This room has not been added" });
}

describe("NIRTechnicianInputForm never drops a typed room (slice 1 PR-A)", () => {
  it("Save Draft stops for a typed room; Add room saves it in the same draft", async () => {
    const calls = await renderLoaded();
    typeBedroom();
    await pressSaveDraft();

    const dialog = await unaddedDialog();
    expect(dialog).toHaveTextContent("Bedroom 4");
    expect(drafts(calls)).toHaveLength(0);
    expect(tracked.calls).toBe(0);

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Add room" })); });
    await waitFor(() => expect(drafts(calls)).toHaveLength(1));
    const rooms = bodyOf(drafts(calls)[0]).affectedAreas.map((area) => area.roomZoneId);
    expect(rooms).toEqual(["Kitchen", "Bedroom 4"]);
    expect(tracked.calls).toBe(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("a second typed room after a resumed save also saves", async () => {
    // The resume request is cleared after each use. Left set, the second
    // "Add room" would request the same action again, React would see no
    // change, and the save would silently not run.
    const calls = await renderLoaded();
    typeBedroom();
    await pressSaveDraft();
    await unaddedDialog();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Add room" })); });
    await waitFor(() => expect(drafts(calls)).toHaveLength(1));

    const type = screen.getByText("Room Type").parentElement?.querySelector("select");
    if (!type) throw new Error("Missing room type picker");
    fireEvent.change(type, { target: { value: "Bedroom" } });
    fireEvent.change(input("Room name or number"), { target: { value: "5" } });
    fireEvent.change(input("Length (m)"), { target: { value: "3" } });
    fireEvent.change(input("Width (m)"), { target: { value: "3" } });
    fireEvent.click(screen.getByLabelText("Carpet"));
    await pressSaveDraft();
    await unaddedDialog();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Add room" })); });

    await waitFor(() => expect(drafts(calls)).toHaveLength(2));
    expect(bodyOf(drafts(calls)[1]).affectedAreas.map((area) => area.roomZoneId))
      .toEqual(["Kitchen", "Bedroom 4", "Bedroom 5"]);
  });

  it("Discard saves without the typed room and clears the form", async () => {
    const calls = await renderLoaded();
    typeBedroom();
    await pressSaveDraft();
    await unaddedDialog();

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Discard" })); });
    await waitFor(() => expect(drafts(calls)).toHaveLength(1));
    expect(bodyOf(drafts(calls)[0]).affectedAreas.map((area) => area.roomZoneId)).toEqual(["Kitchen"]);
    expect(input("Length (m)").value).not.toBe("4");
  });

  it("does not ask when nothing was typed, or after the room was added", async () => {
    const calls = await renderLoaded();
    await pressSaveDraft();
    await waitFor(() => expect(drafts(calls)).toHaveLength(1));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    typeBedroom();
    fireEvent.click(screen.getByRole("button", { name: "Add Area" }));
    await pressSaveDraft();
    await waitFor(() => expect(drafts(calls)).toHaveLength(2));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(bodyOf(drafts(calls)[1]).affectedAreas.map((area) => area.roomZoneId))
      .toEqual(["Kitchen", "Bedroom 4"]);
  });

  it("an edit opened and left unchanged saves without asking", async () => {
    const calls = await renderLoaded();
    fireEvent.click(screen.getByRole("button", { name: "Edit Kitchen" }));
    await pressSaveDraft();
    await waitFor(() => expect(drafts(calls)).toHaveLength(1));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("an edited room that was not updated asks; Discard keeps the stored room unchanged", async () => {
    const calls = await renderLoaded();
    fireEvent.click(screen.getByRole("button", { name: "Edit Kitchen" }));
    fireEvent.change(input("Length (m)"), { target: { value: "6" } });
    await pressSaveDraft();

    await unaddedDialog();
    expect(screen.getByRole("button", { name: "Update room" })).toBeInTheDocument();
    expect(drafts(calls)).toHaveLength(0);

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Discard" })); });
    await waitFor(() => expect(drafts(calls)).toHaveLength(1));
    const [kitchen] = bodyOf(drafts(calls)[0]).affectedAreas;
    expect(kitchen).toMatchObject({ id: "area-loaded-1", roomZoneId: "Kitchen", affectedAreaSqm: 10 });
    expect(kitchen.description ?? "").not.toContain("6m");
  });

  it("ticking only 'replace the recorded area' on an edit asks; Update room saves the new size", async () => {
    // Codex review round 1 (RA-8877): the choice lives outside the form values,
    // so it was not compared and the save went out with the old 8 m2.
    const calls = await renderLoaded({ recordedSqm: 8 });
    fireEvent.click(screen.getByRole("button", { name: "Edit Kitchen" }));
    fireEvent.click(screen.getByLabelText(/Replace the recorded affected area/));
    await pressSaveDraft();

    await unaddedDialog();
    expect(drafts(calls)).toHaveLength(0);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Update room" })); });
    await waitFor(() => expect(drafts(calls)).toHaveLength(1));
    const [kitchen] = bodyOf(drafts(calls)[0]).affectedAreas;
    expect(kitchen).toMatchObject({ id: "area-loaded-1", affectedAreaSqm: 10 });
  });

  it("an edit whose recorded size already differs saves unchanged without asking", async () => {
    const calls = await renderLoaded({ recordedSqm: 8 });
    fireEvent.click(screen.getByRole("button", { name: "Edit Kitchen" }));
    await pressSaveDraft();
    await waitFor(() => expect(drafts(calls)).toHaveLength(1));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(bodyOf(drafts(calls)[0]).affectedAreas[0]).toMatchObject({ affectedAreaSqm: 8 });
  });

  it("a room that fails Add validation is not saved; focus returns to the room name", async () => {
    const calls = await renderLoaded();
    typeBedroom({ withMaterial: false });
    await pressSaveDraft();
    await unaddedDialog();

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Add room" })); });
    expect(notification.error).toHaveBeenCalledWith("Please select at least one affected material");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(document.activeElement?.id).toBe("affected-area-room-name"));
    // Nothing was saved and the save never reached the badge.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(drafts(calls)).toHaveLength(0);
    expect(tracked.calls).toBe(0);
  });

  it("Review asks first; after Add room, Submit sends one draft holding the room", async () => {
    const calls = await renderLoaded();
    typeBedroom();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Review & Submit/ })); });
    await unaddedDialog();
    expect(screen.queryByRole("button", { name: /Submit inspection/ })).not.toBeInTheDocument();

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Add room" })); });
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: /Submit inspection/ })); });

    await waitFor(() => expect(drafts(calls)).toHaveLength(1));
    // Settle any pending effects, then confirm the resumed action ran once.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(drafts(calls)).toHaveLength(1);
    expect(bodyOf(drafts(calls)[0]).affectedAreas.map((area) => area.roomZoneId))
      .toEqual(["Kitchen", "Bedroom 4"]);
  });
});
