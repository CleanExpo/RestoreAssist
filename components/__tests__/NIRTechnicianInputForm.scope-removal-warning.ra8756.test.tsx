// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

// RA-8756, founder ruling 03/12/2026: unticking a work type removes every saved
// line the form holds for that type, including lines it never shows (added on
// the Scope screen or by AI scope) and their quantities and rates. The form
// asks first, on every action that unticks a type; Cancel deletes nothing; and
// a save leaves out a saved line only when the technician agreed to remove it.

vi.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: { id: "synthetic-owner" } } }) }));
vi.mock("react-hot-toast", () => ({
  default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), loading: vi.fn(), dismiss: vi.fn() }),
}));
vi.mock("@/components/inspection/MoistureMappingCanvas", () => ({ default: () => null }));
vi.mock("@/components/inspection/ClassificationSuggestion", () => ({ default: () => null }));
vi.mock("@/components/inspection/NIRClaimAssessmentPanel", () => ({ default: () => null }));
vi.mock("@/components/inspection/MakeSafeChecklist", () => ({ MakeSafeChecklist: () => null }));
vi.mock("@/components/inspection/ClaimTypePicker", () => ({ default: () => null }));

import NIRTechnicianInputForm, { scopeLinesForDraftSave } from "@/components/NIRTechnicianInputForm";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

type Call = { url: string; init?: RequestInit };
type Reply = { ok: boolean; status: number; json: () => Promise<unknown> };
const OK: Reply = { ok: true, status: 200, json: async () => ({}) };

const AIR = ["scope-air-1", "scope-air-2"];

// Install Air Movers holds two lines and Remove Carpet one. The form shows a
// tick for each type and none of the quantities, rates or second lines.
const LOADED_LINES = [
  { id: "scope-form-1", itemType: "demolish_drywall", description: "Demolish Drywall", specification: "1.2 m" },
  { id: AIR[0], itemType: "install_air_movers", description: "Air movers x4", quantity: 4, rate: 55,
    source: "equipment_calculator" },
  { id: AIR[1], itemType: "install_air_movers", description: "Extra air movers, hallway", quantity: 2 },
  { id: "scope-carpet-1", itemType: "remove_carpet", description: "Remove Carpet", quantity: 38, unit: "sqm" },
];

async function renderLoaded(draftReply?: (n: number) => Promise<Reply> | Reply) {
  const calls: Call[] = [];
  let draftSaves = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url.endsWith("/draft-snapshot") && draftReply) {
      draftSaves += 1;
      return draftReply(draftSaves);
    }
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
              id: "area-loaded-1", roomZoneId: "Kitchen", affectedAreaSqm: 10,
              affectedSquareFootage: 107.6, waterSource: "Clean Water", timeSinceLoss: 4,
              description: "Dimensions: 2m × 5m × 2.4m. Materials: Carpet", height: 2.4,
            }],
            scopeItems: LOADED_LINES,
            photos: [{ id: "photo-1", url: "https://example.test/photo-1.jpg" }],
          },
        }),
      };
    }
    return OK;
  }));
  await act(async () => { render(<NIRTechnicianInputForm reportId="rep-1" />); });
  await screen.findByDisplayValue("1.2 m");
  return calls;
}

/** Stands in for the browser's question: true is OK, false is Cancel. */
function answer(reply: boolean) {
  const confirm = vi.fn((_message?: string) => reply);
  vi.stubGlobal("confirm", confirm);
  return confirm;
}

function drafts(calls: Call[]) {
  return calls.filter((call) => call.url.endsWith("/draft-snapshot"));
}

async function bodyOfDraft(calls: Call[], n: number) {
  const saves = await waitFor(() => {
    const found = drafts(calls);
    if (found.length < n) throw new Error(`expected ${n} draft saves, saw ${found.length}`);
    return found;
  });
  return JSON.parse(String(saves[n - 1].init?.body)) as {
    scopeItems: Array<{ id: string; itemType: string }>;
    baseIds: { scopeItems: string[]; affectedAreas: string[] };
    affectedAreas: Array<{ id: string }>;
  };
}

async function saveDraft(calls: Call[], n: number) {
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save Draft" })); });
  return bodyOfDraft(calls, n);
}

function box(label: string) {
  const input = screen.getByText(label).parentElement?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (!input) throw new Error(`no checkbox for ${label}`);
  return input;
}

const tick = (label: string) => fireEvent.click(box(label));

function sentOfType(body: { scopeItems: Array<{ id: string; itemType: string }> }, itemType: string) {
  return body.scopeItems.filter((item) => item.itemType === itemType).map((item) => item.id);
}

/** The ids this save would make the server delete: named, and not sent back. */
function deleted(body: { scopeItems: Array<{ id: string }>; baseIds: { scopeItems: string[] } }) {
  const sent = new Set(body.scopeItems.map((item) => item.id));
  return body.baseIds.scopeItems.filter((id) => !sent.has(id)).sort();
}

async function quickFill(templateName: string) {
  await act(async () => { fireEvent.click(await screen.findByRole("button", { name: /^Quick Fill$/ })); });
  const template = await screen.findByRole("button", { name: new RegExp(templateName) });
  await act(async () => { fireEvent.click(template); });
}

describe("NIRTechnicianInputForm asks before unticking a type removes saved scope lines (RA-8756)", () => {
  it("names the type and how many saved lines it holds; Cancel keeps the tick and deletes nothing", async () => {
    const confirm = answer(false);
    const calls = await renderLoaded();
    tick("Install Air Movers");

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0][0]).toContain("Install Air Movers: 2 saved lines");
    expect(box("Install Air Movers")).toBeChecked();
    const body = await saveDraft(calls, 1);
    expect(sentOfType(body, "install_air_movers")).toEqual(AIR);
    expect(deleted(body)).toEqual([]);
  });

  it("asks for a type that holds a single saved line too", async () => {
    const confirm = answer(false);
    const calls = await renderLoaded();
    tick("Remove Carpet");

    expect(confirm.mock.calls[0][0]).toContain("Remove Carpet: 1 saved line");
    expect(deleted(await saveDraft(calls, 1))).toEqual([]);
  });

  it("OK unticks, and the next save removes exactly that type's lines", async () => {
    const confirm = answer(true);
    const calls = await renderLoaded();
    tick("Install Air Movers");

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(box("Install Air Movers")).not.toBeChecked();
    expect(deleted(await saveDraft(calls, 1))).toEqual(AIR);
  });

  it("does not ask about a type that was never saved", async () => {
    const confirm = answer(false);
    const calls = await renderLoaded();
    tick("Containment Setup");
    tick("Containment Setup");

    expect(confirm).not.toHaveBeenCalled();
    expect(box("Containment Setup")).not.toBeChecked();
    const body = await saveDraft(calls, 1);
    expect(sentOfType(body, "containment_setup")).toEqual([]);
    expect(deleted(body)).toEqual([]);
  });

  it("asks about a type this form saved for the first time", async () => {
    const confirm = answer(false);
    const calls = await renderLoaded();
    tick("Containment Setup");
    const first = await saveDraft(calls, 1);
    tick("Containment Setup");

    expect(confirm).toHaveBeenCalledTimes(1);
    const second = await saveDraft(calls, 2);
    expect(sentOfType(second, "containment_setup")).toEqual(sentOfType(first, "containment_setup"));
    expect(deleted(second)).toEqual([]);
  });

  it("ticking a type again withdraws the OK, so the next untick asks again", async () => {
    answer(true);
    const calls = await renderLoaded();
    tick("Install Air Movers");
    tick("Install Air Movers");
    const confirm = answer(false);
    tick("Install Air Movers");

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(box("Install Air Movers")).toBeChecked();
    expect(deleted(await saveDraft(calls, 1))).toEqual([]);
  });

  it("Cancel while a save is out keeps the lines in the next save", async () => {
    let release: (reply: Reply) => void = () => {};
    const calls = await renderLoaded((n) =>
      n === 1 ? new Promise<Reply>((resolve) => { release = resolve; }) : OK);
    await saveDraft(calls, 1);
    const confirm = answer(false);
    tick("Install Air Movers");
    await act(async () => { release(OK); });
    await waitFor(() => expect(screen.getByRole("button", { name: "Save Draft" })).not.toBeDisabled());

    expect(confirm).toHaveBeenCalledTimes(1);
    const second = await saveDraft(calls, 2);
    expect(sentOfType(second, "install_air_movers")).toEqual(AIR);
    expect(deleted(second)).toEqual([]);
  });

  it("asks about a type whose first save is still out", async () => {
    let release: (reply: Reply) => void = () => {};
    const calls = await renderLoaded((n) =>
      n === 1 ? new Promise<Reply>((resolve) => { release = resolve; }) : OK);
    tick("Containment Setup");
    const first = await saveDraft(calls, 1);
    const confirm = answer(false);
    tick("Containment Setup");
    await act(async () => { release(OK); });
    await waitFor(() => expect(screen.getByRole("button", { name: "Save Draft" })).not.toBeDisabled());

    expect(confirm).toHaveBeenCalledTimes(1);
    const second = await saveDraft(calls, 2);
    expect(sentOfType(second, "containment_setup")).toEqual(sentOfType(first, "containment_setup"));
  });

  it("keeps an agreed removal through a failed save and does not ask twice", async () => {
    const confirm = answer(true);
    const calls = await renderLoaded((n) =>
      n === 1 ? { ok: false, status: 500, json: async () => ({ error: "Server fault" }) } : OK);
    tick("Install Air Movers");
    expect(deleted(await saveDraft(calls, 1))).toEqual(AIR);
    expect(deleted(await saveDraft(calls, 2))).toEqual(AIR);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(deleted(await saveDraft(calls, 3))).toEqual([]);
  });

  it("Submit keeps the lines when the technician cancelled", async () => {
    answer(false);
    const calls = await renderLoaded();
    tick("Install Air Movers");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Review & Submit/ })); });
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: /Submit inspection/ })); });

    const body = await bodyOfDraft(calls, 1);
    expect(sentOfType(body, "install_air_movers")).toEqual(AIR);
    expect(deleted(body)).toEqual([]);
  });
});

describe("NIRTechnicianInputForm asks before Quick Fill removes saved scope lines (RA-8756)", () => {
  // Mould Remediation ticks neither Remove Carpet nor Install Air Movers.
  it("lists every type it would untick; Cancel leaves the whole form as it was", async () => {
    const confirm = answer(false);
    const calls = await renderLoaded();
    await quickFill("Mould Remediation");

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0][0]).toContain("Remove Carpet: 1 saved line");
    expect(confirm.mock.calls[0][0]).toContain("Install Air Movers: 2 saved lines");
    expect(confirm.mock.calls[0][0]).not.toContain("Demolish Drywall");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByDisplayValue("1 Test St")).toBeInTheDocument();
    expect(box("Install Air Movers")).toBeChecked();
    expect(box("Containment Setup")).not.toBeChecked();
    const body = await saveDraft(calls, 1);
    expect(body.affectedAreas.map((area) => area.id)).toEqual(["area-loaded-1"]);
    expect(deleted(body)).toEqual([]);
  });

  it("OK fills the form, and the next save removes the unticked types' lines only", async () => {
    answer(true);
    const calls = await renderLoaded();
    await quickFill("Mould Remediation");

    // This template is a mould claim, whose screen has no scope checklist, so
    // the save body is what shows the new selection.
    const body = await saveDraft(calls, 1);
    expect(sentOfType(body, "containment_setup")).toHaveLength(1);
    expect(deleted(body)).toEqual([...AIR, "scope-carpet-1"].sort());
    expect(sentOfType(body, "demolish_drywall")).toEqual(["scope-form-1"]);
  });

  it("asks again after the technician ticked back a type they had agreed to remove", async () => {
    answer(true);
    const calls = await renderLoaded();
    tick("Install Air Movers");
    tick("Install Air Movers");
    const confirm = answer(false);
    await quickFill("Mould Remediation");

    expect(confirm.mock.calls[0][0]).toContain("Install Air Movers: 2 saved lines");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(deleted(await saveDraft(calls, 1))).toEqual([]);
  });
});

// On a new job the save waits for the inspection to be created, and the form
// stays usable. What is sent must be what is ticked and typed when it is sent,
// or a type unticked in that wait is stored and then held back for good.
describe("NIRTechnicianInputForm sends the scope as it stands when the save goes out (RA-8756)", () => {
  const NEW_JOB = { claimType: "WATER", propertyAddress: "1 Test St", propertyPostcode: "4000" };

  async function renderNewJob() {
    const calls: Call[] = [];
    let created: () => void = () => {};
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url === "/api/inspections" && init?.method === "POST") {
        await new Promise<void>((resolve) => { created = resolve; });
        return { ok: true, status: 201, json: async () => ({ inspection: { id: "insp-new" } }) };
      }
      return OK;
    }));
    await act(async () => { render(<NIRTechnicianInputForm initialData={NEW_JOB} />); });
    /** Presses Save Draft and stops while the inspection is being created. */
    const pressSave = async () => {
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save Draft" })); });
      await waitFor(() => expect(calls.some((c) => c.init?.method === "POST" && c.url === "/api/inspections")).toBe(true));
      expect(drafts(calls)).toHaveLength(0);
    };
    const finishCreation = async () => {
      await act(async () => { created(); });
    };
    return { calls, pressSave, finishCreation };
  }

  async function idle() {
    await waitFor(() => expect(screen.getByRole("button", { name: "Save Draft" })).not.toBeDisabled());
  }

  it("does not store a type unticked while the inspection was being created", async () => {
    const confirm = answer(false);
    const { calls, pressSave, finishCreation } = await renderNewJob();
    tick("Containment Setup");
    await pressSave();
    tick("Containment Setup");
    await finishCreation();

    const first = await bodyOfDraft(calls, 1);
    expect(sentOfType(first, "containment_setup")).toEqual([]);
    await idle();
    const second = await saveDraft(calls, 2);
    expect(sentOfType(second, "containment_setup")).toEqual([]);
    expect(box("Containment Setup")).not.toBeChecked();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("sends the specification typed while the inspection was being created", async () => {
    const { calls, pressSave, finishCreation } = await renderNewJob();
    tick("Demolish Drywall");
    await pressSave();
    fireEvent.change(screen.getByPlaceholderText("Height (e.g., 2ft)"), { target: { value: "2ft" } });
    await finishCreation();

    const first = await bodyOfDraft(calls, 1);
    expect(first.scopeItems).toEqual([expect.objectContaining({ itemType: "demolish_drywall", specification: "2ft" })]);
  });
});

// The one place a save is built. It holds the rule whatever unticked the type,
// so a screen action added later cannot remove saved lines without the question.
describe("scopeLinesForDraftSave leaves out a saved line only when its removal was agreed (RA-8756)", () => {
  const held = () => ({ install_air_movers: [...AIR] });

  it("neither sends nor names an unticked type's saved lines that were not agreed", () => {
    const result = scopeLinesForDraftSave(new Set(), {}, held(), {}, new Set(AIR), new Set());
    expect(result.scopeItems).toEqual([]);
    expect(result.namedIds).toEqual([]);
    expect(result.withheldIds).toEqual(AIR);
    expect(result.removedTypes).toEqual([]);
  });

  it("names them for removal once every one was agreed", () => {
    const result = scopeLinesForDraftSave(new Set(), {}, held(), {}, new Set(AIR), new Set(AIR));
    expect(result.namedIds).toEqual(AIR);
    expect(result.withheldIds).toEqual([]);
    expect(result.removedTypes).toEqual(["install_air_movers"]);
  });

  it("holds the whole type back when only some of its lines were agreed", () => {
    const result = scopeLinesForDraftSave(new Set(), {}, held(), {}, new Set(AIR), new Set([AIR[0]]));
    expect(result.namedIds).toEqual([]);
    expect(result.withheldIds).toEqual(AIR);
    expect(result.removedTypes).toEqual([]);
  });

  it("drops a type that was never saved without any agreement", () => {
    const result = scopeLinesForDraftSave(new Set(), {}, held(), {}, new Set(), new Set());
    expect(result.namedIds).toEqual([]);
    expect(result.removedTypes).toEqual(["install_air_movers"]);
  });
});
