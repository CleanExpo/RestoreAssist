// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

// RA-8756: draft save deleted every scope line on the job and wrote back only
// the form's checkbox types, and deleted every area the payload did not name.
// The server now deletes only scope lines and areas named in baseIds (the B23
// rule). This pins the form's side: it names only the lines and areas it
// loaded, sends each line by id, leaves lines it cannot show out of the save,
// and does not blank a stored specification on reopen.

vi.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: { id: "synthetic-owner" } } }) }));
vi.mock("react-hot-toast", () => ({ default: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/components/inspection/MoistureMappingCanvas", () => ({ default: () => null }));
vi.mock("@/components/inspection/ClassificationSuggestion", () => ({ default: () => null }));
vi.mock("@/components/inspection/NIRClaimAssessmentPanel", () => ({ default: () => null }));
vi.mock("@/components/inspection/MakeSafeChecklist", () => ({ MakeSafeChecklist: () => null }));
vi.mock("@/components/inspection/ClaimTypePicker", () => ({ default: () => null }));

import NIRTechnicianInputForm from "@/components/NIRTechnicianInputForm";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type DraftReply = { ok: boolean; status: number; json: () => Promise<unknown> };

async function renderLoaded(
  extraScopeItems: Array<Record<string, unknown>> = [],
  options: {
    // Replaces the default first line, scope-form-1 ("1.2 m").
    formLine?: Record<string, unknown>;
    shownValue?: string;
    // The reply to the nth draft save (1-based); default 200.
    draftReply?: (n: number) => Promise<DraftReply> | DraftReply;
  } = {},
) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  let draftSaves = 0;
  // Unticking a type with saved lines asks first; these cases answer OK. The
  // question itself is pinned in the scope-removal-warning test.
  vi.stubGlobal("confirm", vi.fn(() => true));
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url.endsWith("/draft-snapshot") && options.draftReply) {
      draftSaves += 1;
      return options.draftReply(draftSaves);
    }
    if (url.startsWith("/api/inspections?reportId=")) {
      return {
        ok: true,
        json: async () => ({
          inspection: {
            id: "insp-1", claimType: "WATER", propertyAddress: "1 Test St",
            propertyPostcode: "4000", technicianName: "Tech",
            environmentalData: [],
            moistureReadings: [],
            affectedAreas: [{
              id: "area-loaded-1", roomZoneId: "Kitchen", affectedAreaSqm: 10,
              affectedSquareFootage: 107.6, waterSource: "Clean Water", timeSinceLoss: 4,
              description: "Dimensions: 2m × 5m × 2.4m. Materials: Carpet", height: 2.4,
            }],
            scopeItems: [
              // The form's own checkbox line, with a stored specification.
              options.formLine ?? { id: "scope-form-1", itemType: "demolish_drywall",
                description: "Demolish Drywall", specification: "1.2 m", source: null },
              // Written by the equipment calculator: not a type the form shows.
              { id: "scope-calc-1", itemType: "air_mover", description: "Air Mover x3",
                quantity: 3, unit: "unit/day", source: "equipment_calculator" },
              // Added on the Scope screen with a free-text type.
              { id: "scope-screen-1", itemType: "Extraction", description: "Truck-mount extraction",
                quantity: 1, unit: "job", source: null },
              ...extraScopeItems,
            ],
            photos: [],
          },
        }),
      };
    }
    return { ok: true, json: async () => ({}) };
  }));
  await act(async () => { render(<NIRTechnicianInputForm reportId="rep-1" />); });
  await screen.findByDisplayValue(options.shownValue ?? "1.2 m");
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

function scopeCheckbox(label: string) {
  const box = screen.getByText(label).parentElement?.querySelector('input[type="checkbox"]');
  if (!box) throw new Error(`no checkbox for ${label}`);
  return box;
}

describe("NIRTechnicianInputForm draft save names the scope lines and areas it loaded (RA-8756)", () => {
  it("names only its own loaded line and area, sends the line by id, and leaves its stored specification alone", async () => {
    const calls = await renderLoaded();
    const body = await saveDraft(calls, 1);

    expect(body.baseIds.scopeItems).toEqual(["scope-form-1"]);
    expect(body.baseIds.affectedAreas).toEqual(["area-loaded-1"]);
    // Lines written elsewhere are neither sent nor named, so the server keeps them.
    expect(body.scopeItems).toEqual([
      { id: "scope-form-1", itemType: "demolish_drywall", description: "Demolish Drywall" },
    ]);
    expect(body.affectedAreas.map((a: { id: string }) => a.id)).toEqual(["area-loaded-1"]);
  });

  it("sends a changed specification for a kept line", async () => {
    const calls = await renderLoaded();
    fireEvent.change(screen.getByDisplayValue("1.2 m"), { target: { value: "1.5 m" } });
    const body = await saveDraft(calls, 1);
    expect(body.scopeItems).toEqual([
      { id: "scope-form-1", itemType: "demolish_drywall", description: "Demolish Drywall", specification: "1.5 m" },
    ]);
  });

  it("gives a newly ticked line a client id, names it, and reuses it on the next save", async () => {
    const calls = await renderLoaded();
    fireEvent.click(scopeCheckbox("Remove Carpet"));
    const first = await saveDraft(calls, 1);
    const added = first.scopeItems.find((item: { itemType: string }) => item.itemType === "remove_carpet");
    expect(added.id).toMatch(UUID_V4);
    expect(first.baseIds.scopeItems).toContain(added.id);

    const second = await saveDraft(calls, 2);
    const again = second.scopeItems.filter((item: { itemType: string }) => item.itemType === "remove_carpet");
    expect(again.map((item: { id: string }) => item.id)).toEqual([added.id]);
  });

  it("names an unticked loaded line once, so the server removes it, then stops naming it", async () => {
    const calls = await renderLoaded();
    fireEvent.click(scopeCheckbox("Demolish Drywall"));
    const first = await saveDraft(calls, 1);
    expect(first.baseIds.scopeItems).toEqual(["scope-form-1"]);
    expect(first.scopeItems).toEqual([]);

    const second = await saveDraft(calls, 2);
    expect(second.baseIds.scopeItems).toEqual([]);
  });
});

// Codex verdict on ec8140b4b: unticking a loaded type and ticking it again
// before saving sent specification: null, so the save blanked a stored
// specification. Remove Carpet has no specification field, so the technician
// could neither see nor restore it. A specification is now sent only when the
// technician typed in that type's field in this form.
describe("NIRTechnicianInputForm draft save sends a specification only when the technician typed it (RA-8756)", () => {
  const carpetLine = { id: "scope-carpet-1", itemType: "remove_carpet", description: "Remove Carpet",
    specification: "Preserve material note", source: null };

  it("leaves a stored specification alone when a type with no field is unticked and ticked again", async () => {
    const calls = await renderLoaded([carpetLine]);
    fireEvent.click(scopeCheckbox("Remove Carpet"));
    fireEvent.click(scopeCheckbox("Remove Carpet"));
    const body = await saveDraft(calls, 1);
    expect(body.scopeItems).toContainEqual(
      { id: "scope-carpet-1", itemType: "remove_carpet", description: "Remove Carpet" });
  });

  it("shows and keeps the stored specification when its field's type is unticked and ticked again", async () => {
    const calls = await renderLoaded();
    fireEvent.click(scopeCheckbox("Demolish Drywall"));
    fireEvent.click(scopeCheckbox("Demolish Drywall"));
    expect(screen.getByDisplayValue("1.2 m")).toBeInTheDocument();
    const body = await saveDraft(calls, 1);
    expect(body.scopeItems).toEqual([
      { id: "scope-form-1", itemType: "demolish_drywall", description: "Demolish Drywall" },
    ]);
  });

  it("sends null when the technician clears the field", async () => {
    const calls = await renderLoaded();
    fireEvent.change(screen.getByDisplayValue("1.2 m"), { target: { value: "" } });
    const body = await saveDraft(calls, 1);
    expect(body.scopeItems).toEqual([
      { id: "scope-form-1", itemType: "demolish_drywall", description: "Demolish Drywall", specification: null },
    ]);
  });

  // Codex verdict on 623061afe: the edit was recorded by type, so typing in
  // the one field sent the new value for every line of that type and
  // overwrote a second line's own stored specification.
  it("sends a typed specification only for the line the field shows, never another line of the type", async () => {
    const calls = await renderLoaded([{ id: "scope-second", itemType: "demolish_drywall",
      description: "Demolish Drywall", specification: "2.4 m", source: null }]);
    fireEvent.change(screen.getByDisplayValue("1.2 m"), { target: { value: "1.5 m" } });
    const body = await saveDraft(calls, 1);
    expect(body.scopeItems).toEqual([
      { id: "scope-form-1", itemType: "demolish_drywall", description: "Demolish Drywall", specification: "1.5 m" },
      { id: "scope-second", itemType: "demolish_drywall", description: "Demolish Drywall" },
    ]);
  });

  // Advisor review of 7a36cf071: edits were never consumed, so every later
  // save re-sent the typed value and would overwrite a specification changed
  // on another screen after it was saved.
  it("sends a typed specification once: a later save leaves the stored line alone", async () => {
    const calls = await renderLoaded();
    fireEvent.change(screen.getByDisplayValue("1.2 m"), { target: { value: "1.5 m" } });
    const first = await saveDraft(calls, 1);
    expect(first.scopeItems[0]).toHaveProperty("specification", "1.5 m");
    const second = await saveDraft(calls, 2);
    expect(second.scopeItems).toEqual([
      { id: "scope-form-1", itemType: "demolish_drywall", description: "Demolish Drywall" },
    ]);
  });

  it("sends the typed specification again when the save carrying it failed", async () => {
    const calls = await renderLoaded([], {
      draftReply: (n) => (n === 1
        ? { ok: false, status: 500, json: async () => ({ error: "Server fault" }) }
        : { ok: true, status: 200, json: async () => ({}) }),
    });
    fireEvent.change(screen.getByDisplayValue("1.2 m"), { target: { value: "1.5 m" } });
    await saveDraft(calls, 1);
    const retry = await saveDraft(calls, 2);
    expect(retry.scopeItems[0]).toHaveProperty("specification", "1.5 m");
    const after = await saveDraft(calls, 3);
    expect(after.scopeItems[0]).not.toHaveProperty("specification");
  });

  it("sends the newer value when the technician types while a save is out", async () => {
    let release: (reply: DraftReply) => void = () => {};
    const calls = await renderLoaded([], {
      draftReply: (n) => (n === 1
        ? new Promise<DraftReply>((resolve) => { release = resolve; })
        : { ok: true, status: 200, json: async () => ({}) }),
    });
    fireEvent.change(screen.getByDisplayValue("1.2 m"), { target: { value: "1.5 m" } });
    const first = await saveDraft(calls, 1);
    expect(first.scopeItems[0]).toHaveProperty("specification", "1.5 m");
    fireEvent.change(screen.getByDisplayValue("1.5 m"), { target: { value: "1.6 m" } });
    await act(async () => { release({ ok: true, status: 200, json: async () => ({}) }); });
    await waitFor(() => expect(screen.getByRole("button", { name: "Save Draft" })).not.toBeDisabled());
    const second = await saveDraft(calls, 2);
    expect(second.scopeItems[0]).toHaveProperty("specification", "1.6 m");
  });

  it("shows and edits the line that holds the specification when the first line has none", async () => {
    const calls = await renderLoaded(
      [{ id: "scope-second", itemType: "demolish_drywall", description: "Demolish Drywall",
        specification: "2.4 m", source: null }],
      { formLine: { id: "scope-first", itemType: "demolish_drywall", description: "Demolish Drywall",
        specification: null, source: null }, shownValue: "2.4 m" },
    );
    fireEvent.change(screen.getByDisplayValue("2.4 m"), { target: { value: "2.5 m" } });
    const body = await saveDraft(calls, 1);
    expect(body.scopeItems).toEqual([
      { id: "scope-first", itemType: "demolish_drywall", description: "Demolish Drywall" },
      { id: "scope-second", itemType: "demolish_drywall", description: "Demolish Drywall", specification: "2.5 m" },
    ]);
  });

  it("gives a newly ticked type its typed specification once, on one client id", async () => {
    const calls = await renderLoaded([], { formLine: { id: "scope-carpet-1", itemType: "remove_carpet",
      description: "Remove Carpet", specification: "Lounge", source: null }, shownValue: "Tech" });
    fireEvent.click(scopeCheckbox("Demolish Drywall"));
    fireEvent.change(screen.getByPlaceholderText("Height (e.g., 2ft)"), { target: { value: "1.8 m" } });
    const first = await saveDraft(calls, 1);
    const added = first.scopeItems.find((item: { itemType: string }) => item.itemType === "demolish_drywall");
    expect(added.id).toMatch(UUID_V4);
    expect(added).toHaveProperty("specification", "1.8 m");
    const second = await saveDraft(calls, 2);
    expect(second.scopeItems.filter((item: { itemType: string }) => item.itemType === "demolish_drywall"))
      .toEqual([{ id: added.id, itemType: "demolish_drywall", description: "Demolish Drywall" }]);
  });

  it("starts a line ticked again after its removal was saved with an empty field and no specification", async () => {
    const calls = await renderLoaded();
    fireEvent.click(scopeCheckbox("Demolish Drywall"));
    await saveDraft(calls, 1);
    fireEvent.click(scopeCheckbox("Demolish Drywall"));
    expect(screen.queryByDisplayValue("1.2 m")).not.toBeInTheDocument();
    const second = await saveDraft(calls, 2);
    const line = second.scopeItems.find((item: { itemType: string }) => item.itemType === "demolish_drywall");
    expect(line.id).toMatch(UUID_V4);
    expect(line.id).not.toBe("scope-form-1");
    expect(line).not.toHaveProperty("specification");
  });
});
