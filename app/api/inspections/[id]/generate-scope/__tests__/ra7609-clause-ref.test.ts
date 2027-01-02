/**
 * RA-7609: generate-scope still stuffs the IICRC reference into justification
 * and never writes ScopeItem.clauseRef. Store clauseRefs[0] from
 * determineScopeItems; leave the justification text unchanged.
 *
 * This test must fail on current main before the write is added.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { determineScopeItems } from "@/lib/nir-scope-determination";

const getServerSession = vi.fn();
const userFindUnique = vi.fn();
const inspectionFindFirst = vi.fn();
const inspectionUpdate = vi.fn().mockResolvedValue({});
const usageEventCreate = vi.fn().mockResolvedValue({});
const safeRetrieveSimilarJobs = vi.fn();
const resolveWorkspaceAiKey = vi.fn();
const generateScopeStream = vi.fn();
const scopeItemCreateMany = vi.fn().mockResolvedValue({ count: 1 });
const scopeItemDeleteMany = vi.fn().mockResolvedValue({ count: 0 });
const assessS500IntakeComplete = vi.fn().mockResolvedValue({ ok: true });

vi.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
const sketchRooms = vi.fn(async (): Promise<Array<{ name: string }>> => []);
vi.mock("@/lib/prisma", () => ({
  prisma: {
    sketchRoom: { findMany: () => sketchRooms() },
    user: { findUnique: (...args: unknown[]) => userFindUnique(...args) },
    inspection: {
      findFirst: (...args: unknown[]) => inspectionFindFirst(...args),
      update: (...args: unknown[]) => inspectionUpdate(...args),
    },
    usageEvent: { create: (...args: unknown[]) => usageEventCreate(...args) },
    scopeItem: {
      deleteMany: (...args: unknown[]) => scopeItemDeleteMany(...args),
      createMany: (...args: unknown[]) => scopeItemCreateMany(...args),
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        scopeItem: {
          deleteMany: scopeItemDeleteMany,
          createMany: scopeItemCreateMany,
        },
      }),
  },
}));
const scopePrompt = vi.fn((_input: any) => "scope user message");
vi.mock("@/lib/scope-narrative-prompts", () => ({
  buildScopeUserMessage: (input: unknown) => scopePrompt(input),
}));
vi.mock("@/lib/ai/rag-context", () => ({
  safeRetrieveSimilarJobs: (...args: unknown[]) =>
    safeRetrieveSimilarJobs(...args),
}));
vi.mock("@/lib/ai/claim-type-prompts", () => ({
  getClaimTypePrompt: () => "system prompt",
  getMultiClaimPrompt: () => "multi system prompt",
}));
vi.mock("@/lib/services/ai/generate-scope", () => ({
  generateScopeStream: (...args: unknown[]) => generateScopeStream(...args),
}));
// The S500 intake gate has its own suite; here intake is complete unless a
// case says otherwise.
vi.mock("@/lib/compliance/s500-intake-gate", () => ({
  assessS500IntakeComplete: (...args: unknown[]) =>
    assessS500IntakeComplete(...args),
}));
vi.mock("@/lib/ai/resolve-workspace-ai-key", () => ({
  resolveWorkspaceAiKey: (...args: unknown[]) => resolveWorkspaceAiKey(...args),
  NoWorkspaceKeyError: class NoWorkspaceKeyError extends Error {},
}));

import { POST } from "../route";

const AFFECTED_AREA_M2 = 42;

function postRequest() {
  return new NextRequest(
    "http://localhost/api/inspections/inspection_1/generate-scope",
    {
      method: "POST",
      body: JSON.stringify({ affectedAreaM2: AFFECTED_AREA_M2 }),
    },
  );
}

type CreatedScopeItem = {
  itemType: string;
  description: string;
  justification: string | null;
  clauseRef: string | null | undefined;
};

function createdScopeItems(): CreatedScopeItem[] {
  const call = scopeItemCreateMany.mock.calls[0];
  if (!call) return [];
  return (call[0] as { data: CreatedScopeItem[] }).data;
}

function expectedExtractClauseRef(): string {
  const determined = determineScopeItems({
    category: "2",
    class: "2",
    waterSource: "Clean Water",
    affectedAreas: [
      {
        roomZoneId: "default",
        affectedSquareFootage: AFFECTED_AREA_M2,
      },
    ],
  });
  const extract = determined.find(
    (item) => item.itemType === "extract_standing_water",
  );
  const ref = extract?.clauseRefs?.[0];
  if (!ref) {
    throw new Error(
      "determineScopeItems must yield a clause reference for extract_standing_water",
    );
  }
  return ref;
}

function markdownWithoutInlineCitation(): string {
  return [
    "## 1. Extract Standing Water",
    "",
    "Standing water must be extracted to begin the drying process.",
  ].join("\n");
}

async function* streamMarkdown(text: string) {
  yield {
    type: "content_block_delta",
    delta: { type: "text_delta", text },
  };
}

describe("POST /api/inspections/[id]/generate-scope — RA-7609 clauseRef", () => {
  beforeEach(() => {
    getServerSession.mockReset();
    userFindUnique.mockReset();
    inspectionFindFirst.mockReset();
    inspectionUpdate.mockReset();
    usageEventCreate.mockReset();
    safeRetrieveSimilarJobs.mockReset();
    resolveWorkspaceAiKey.mockReset();
    generateScopeStream.mockReset();
    scopeItemCreateMany.mockReset();
    scopeItemDeleteMany.mockReset();

    getServerSession.mockResolvedValue({ user: { id: "user_1" } });
    userFindUnique.mockResolvedValue({
      id: "user_1",
      subscriptionStatus: "ACTIVE",
    });
    inspectionFindFirst.mockResolvedValue({
      propertyAddress: "1 Test St, Brisbane, QLD",
      inspectionDate: new Date("2026-07-01T00:00:00.000Z"),
      moistureReadings: [],
      environmentalData: [],
      classifications: [{ category: "2", class: "2" }],
      scopeItems: [],
    });
    inspectionUpdate.mockResolvedValue({});
    usageEventCreate.mockResolvedValue({});
    scopeItemCreateMany.mockResolvedValue({ count: 1 });
    scopeItemDeleteMany.mockResolvedValue({ count: 0 });
    safeRetrieveSimilarJobs.mockResolvedValue({ jobCount: 0, contextPrompt: "" });
    resolveWorkspaceAiKey.mockResolvedValue({
      workspaceId: "ws_1",
      apiKey: "sk-ant-workspace",
    });
  });

  it("stores determineScopeItems clauseRefs[0] and leaves justification unchanged", async () => {
    const expectedClauseRef = expectedExtractClauseRef();
    generateScopeStream.mockResolvedValueOnce({
      ok: true,
      data: streamMarkdown(markdownWithoutInlineCitation()),
    });

    const response = await POST(postRequest(), {
      params: Promise.resolve({ id: "inspection_1" }),
    });
    expect(response.status).toBe(200);
    await response.text();

    expect(scopeItemCreateMany).toHaveBeenCalled();
    const items = createdScopeItems();
    const extract = items.find(
      (item) => item.itemType === "extract_standing_water",
    );
    expect(extract).toBeDefined();
    expect(extract?.clauseRef).toBe(expectedClauseRef);
    expect(extract?.justification).toBe("AI-generated per IICRC S500:2021");
  });

  it("gives every wet material its own clause, and the prompt each point's latest reading (RA-8804)", async () => {
    const reading = (id: string, minute: number, over: object) => ({
      id, location: "Lounge", surfaceType: "Carpet", depth: "Surface", affectedArea: null,
      sketchRoomId: null, sketchRoom: null, mapX: null, mapY: null, moistureLevel: 40, unit: "PERCENT_MC",
      isBaseline: false, isMonitoringPoint: true, invalidatedAt: null,
      recordedAt: new Date(minute * 60_000), createdAt: new Date(minute * 60_000), ...over,
    });
    inspectionFindFirst.mockResolvedValue({
      propertyAddress: "1 Test St, Brisbane, QLD",
      inspectionDate: new Date("2026-07-01T00:00:00.000Z"),
      moistureReadings: [
        reading("old", 1, { moistureLevel: 60 }),
        reading("carpet", 2, {}),
        reading("wall", 3, { surfaceType: "Drywall", moistureLevel: 30 }),
        reading("humid", 4, { moistureLevel: 85, unit: "RH" }),
      ],
      dryingGoalRecord: null,
      environmentalData: [],
      classifications: [{ category: "1", class: "2" }],
      scopeItems: [],
    });
    generateScopeStream.mockResolvedValueOnce({
      ok: true,
      data: streamMarkdown("## 1. Demolish Affected Drywall\n\nRemove it.\n\n## 2. Remove Affected Carpet\n\nRemove it."),
    });
    const response = await POST(postRequest(), { params: Promise.resolve({ id: "inspection_1" }) });
    await response.text();
    const clauseOf = (title: string) => createdScopeItems().find((i) => i.description === title)?.clauseRef;
    expect(clauseOf("Demolish Affected Drywall")).toBeTruthy();
    expect(clauseOf("Remove Affected Carpet")).toBeTruthy();
    const { moistureReadings } = scopePrompt.mock.calls.at(-1)![0];
    expect(moistureReadings.map((r: { reading: string }) => r.reading).sort()).toEqual(["30% MC", "40% MC"]);

    scopeItemCreateMany.mockClear();
    // Work still to be confirmed names its room, and keeps its clause. Part of a title is no match.
    inspectionFindFirst.mockResolvedValueOnce({
      ...(await inspectionFindFirst()),
      moistureReadings: [reading("carpet", 2, { unit: "WME" })],
    });
    generateScopeStream.mockResolvedValueOnce({ ok: true, data: streamMarkdown("## 1. Remove Affected Carpet\n\nIt.\n\n## 2. Remove\n\nIt.") });
    await (await POST(postRequest(), { params: Promise.resolve({ id: "inspection_1" }) })).text();
    expect(clauseOf("Remove Affected Carpet")).toBeTruthy();
    expect(clauseOf("Remove")).toBeNull();

    // Two rooms on the plan share the name, so the older reading may be of the other one.
    sketchRooms.mockResolvedValue([{ name: "Lounge" }, { name: "Lounge" }]);
    generateScopeStream.mockResolvedValueOnce({ ok: true, data: streamMarkdown("## 1. Remove Affected Carpet") });
    await (await POST(postRequest(), { params: Promise.resolve({ id: "inspection_1" }) })).text();
    sketchRooms.mockResolvedValue([]);
    expect(scopePrompt.mock.calls.at(-1)![0].moistureReadings.map((r: { reading: string }) => r.reading)).toContain("60% MC");
  });
});
