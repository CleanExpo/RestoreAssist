/**
 * RA-7607: inspection submit passes square feet into determineScopeItems
 * (which expects m²) and joins areas to moisture readings with strict ===,
 * so "Living Room North Wall" misses "Living room".
 *
 * Found by reading the code, not by executing it. These tests must fail on
 * the unfixed route before the mapping is corrected.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { sqmToSqft } from "@/lib/units";
import { classifyIICRC } from "@/lib/nir-classification-engine";

// Fire walkthrough gate: not under test here (see lib/voice/fire-smoke/__tests__/gate.test.ts).
vi.mock("@/lib/voice/fire-smoke/server", () => ({
  checkFireSubmitGate: async () => ({ blocked: false }),
  claimSubmitWithFireGate: (db: unknown, _inspection: unknown, claim: (tx: unknown) => unknown) =>
    claim(db),
}));
vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

vi.mock("@/lib/idempotency", () => ({
  withIdempotency: (
    _req: unknown,
    _userId: unknown,
    fn: (rawBody?: string) => Promise<Response>,
  ) => fn(),
}));

vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionAssignedWrite: vi.fn().mockResolvedValue({
    ok: true,
    data: { inspectionManyWhere: { id: "insp-1" }, viaAssignment: false },
  }),
}));

vi.mock("@/lib/services/inspection/validate-submission", () => ({
  validateSubmissionPayload: vi.fn().mockReturnValue({ ok: true }),
}));
vi.mock("@/lib/nir-tiered-completion", () => ({
  validateTieredCompletion: vi.fn().mockReturnValue({
    canSubmit: true,
    missingCritical: [],
    missingSupplementary: [],
    warnings: [],
    summary: {},
  }),
}));
vi.mock("@/lib/compliance/make-safe-gate", () => ({
  checkMakeSafeGate: vi.fn().mockResolvedValue({ canSubmit: true, blockers: [] }),
}));
vi.mock("@/lib/compliance/seed-make-safe", () => ({
  ensureMakeSafeSeeded: vi.fn().mockResolvedValue(false),
}));
vi.mock("@/lib/compliance/scope-variation-gate", () => ({
  checkScopeVariationGate: vi
    .fn()
    .mockResolvedValue({ canSubmit: true, blockers: [] }),
}));
vi.mock("@/lib/compliance/nz-moisture-gate", () => ({
  checkNzMoistureGate: vi.fn().mockResolvedValue({ warnings: [] }),
}));
vi.mock("@/lib/compliance/safework-notification-gate", () => ({
  checkSafeworkGate: vi.fn().mockResolvedValue({ notifications: [] }),
}));
vi.mock("@/lib/compliance/nzbs-compliance-gate", () => ({
  checkNzbsGate: vi
    .fn()
    .mockResolvedValue({ canSubmit: true, blockers: [], requiredClauses: [] }),
}));
vi.mock("@/lib/compliance/moisture-trend-anomaly", () => ({
  detectMoistureTrendAnomalies: vi
    .fn()
    .mockResolvedValue({ hasAnomalies: false, anomalies: [] }),
}));
vi.mock("@/lib/compliance/duplicate-detector", () => ({
  detectDuplicateJob: vi.fn().mockResolvedValue({ hasDuplicates: false }),
}));
vi.mock("@/lib/lifecycle/subscribers/next-action", () => ({
  onNextAction: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/evidence/submission-gate", () => ({
  validateSubmission: vi.fn().mockResolvedValue({ completionPercentage: 80 }),
}));

// Real classifyIICRC + determineScopeItems — the defects live in the mapping.
vi.mock("@/lib/nir-building-codes", () => ({
  getBuildingCodeRequirements: vi.fn().mockResolvedValue(null),
  checkBuildingCodeTriggers: vi.fn().mockReturnValue(null),
}));
vi.mock("@/lib/nir-cost-estimation", async (original) => ({
  ...(await original<typeof import("@/lib/nir-cost-estimation")>()),
  estimateCosts: vi.fn().mockResolvedValue({ items: [{ description: "Call-out", category: "Other", quantity: 1, unit: "job", rate: 100, subtotal: 100, isEstimated: true }], contingency: 0 }),
  resolveInspectionRates: vi.fn().mockResolvedValue({ ok: true, rates: null }),
}));

const mockInspectionFindUnique = vi.fn();
const mockInspectionUpdateMany = vi.fn();
const mockInspectionUpdate = vi.fn().mockResolvedValue({});
const mockLiveTeacherFindFirst = vi.fn().mockResolvedValue(null);
const mockLiveTeacherUpdate = vi.fn();
const mockPilotCreate = vi.fn().mockResolvedValue({});
const mockAuditCreate = vi.fn().mockResolvedValue({});
const mockClassificationCreate = vi.fn();
const mockAffectedAreaUpdate = vi.fn().mockResolvedValue({});
const mockScopeItemCreateMany = vi.fn().mockResolvedValue({ count: 0 });
const mockCostEstimateCreateMany = vi.fn().mockResolvedValue({ count: 0 });

const sketchRooms = vi.fn(async (): Promise<Array<{ name: string }>> => []);
vi.mock("@/lib/prisma", () => ({
  prisma: {
    sketchRoom: { findMany: () => sketchRooms() },
    inspection: {
      findUnique: (...a: unknown[]) => mockInspectionFindUnique(...a),
      updateMany: (...a: unknown[]) => mockInspectionUpdateMany(...a),
      update: (...a: unknown[]) => mockInspectionUpdate(...a),
    },
    liveTeacherSession: {
      findFirst: (...a: unknown[]) => mockLiveTeacherFindFirst(...a),
      update: (...a: unknown[]) => mockLiveTeacherUpdate(...a),
    },
    pilotObservation: { create: (...a: unknown[]) => mockPilotCreate(...a) },
    auditLog: { create: (...a: unknown[]) => mockAuditCreate(...a) },
    classification: {
      findFirst: async () => null,
      create: (...a: unknown[]) => mockClassificationCreate(...a),
    },
    // RA-7709: the classification row is written inside a transaction.
    $transaction: (fn: (tx: unknown) => unknown) =>
      fn({
        classification: {
          findFirst: async () => null,
          create: (...a: unknown[]) => mockClassificationCreate(...a),
        },
        $queryRaw: async () => [],
        inspection: { update: async () => ({}) },
        scopeItem: {
          findMany: async () => [],
          createMany: (...a: unknown[]) => mockScopeItemCreateMany(...a),
        },
        costEstimate: {
          deleteMany: async () => ({ count: 0 }),
          createMany: (...a: unknown[]) => mockCostEstimateCreateMany(...a),
        },
      }),
    affectedArea: {
      update: (...a: unknown[]) => mockAffectedAreaUpdate(...a),
    },
  },
}));

import { getServerSession } from "next-auth";
const mockGetServerSession = vi.mocked(getServerSession);

/** 22 m² dual-written the same way draft-snapshot / affected-areas store it. */
const AREA_SQM = 22;
const AREA_SQFT = sqmToSqft(AREA_SQM);

const livingRoomReading = {
  id: "mr-1",
  location: "Living Room North Wall",
  surfaceType: "carpet",
  moistureLevel: 10,
  depth: "Surface",
};

const livingRoomArea = {
  id: "area-1",
  roomZoneId: "Living room",
  affectedAreaSqm: AREA_SQM,
  affectedSquareFootage: AREA_SQFT,
  waterSource: "Grey water",
  timeSinceLoss: 24,
  category: null,
  class: null,
};

const environmentalData = {
  id: "env-1",
  ambientTemperature: 22,
  humidityLevel: 55,
  dewPoint: 12,
  airCirculation: false,
};

const ra7607Inspection = {
  id: "insp-1",
  status: "DRAFT",
  claimType: "WATER",
  propertyAddress: "1 Test St",
  propertyPostcode: "4000",
  inspectionDate: new Date(),
  reportId: null,
  environmentalData,
  moistureReadings: [livingRoomReading],
  affectedAreas: [livingRoomArea],
  scopeItems: [],
  photos: [],
  waterDamageClassification: null,
};

function makeSubmitRequest(): NextRequest {
  return new NextRequest("http://localhost/api/inspections/insp-1/submit", {
    method: "POST",
  });
}

const params = { params: Promise.resolve({ id: "insp-1" }) };

type CreatedScopeItem = {
  itemType: string;
  quantity: number | null;
  unit: string | null;
};

function createdScopeItems(): CreatedScopeItem[] {
  const call = mockScopeItemCreateMany.mock.calls[0];
  if (!call) return [];
  return (call[0] as { data: CreatedScopeItem[] }).data;
}

describe("submit route — RA-7607 scope units and room join", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetServerSession.mockResolvedValue({
      user: { id: "user-1", email: "t@example.com" },
    } as never);
    mockInspectionFindUnique.mockResolvedValue({ ...ra7607Inspection });
    mockInspectionUpdateMany.mockResolvedValue({ count: 1 });
    mockInspectionUpdate.mockResolvedValue({});
    mockPilotCreate.mockResolvedValue({});
    mockAuditCreate.mockResolvedValue({});
    mockClassificationCreate.mockImplementation(async ({ data }: { data: unknown }) => ({
      id: "class-1",
      ...(data as object),
    }));
    mockAffectedAreaUpdate.mockResolvedValue({});
    mockScopeItemCreateMany.mockResolvedValue({ count: 0 });
    mockCostEstimateCreateMany.mockResolvedValue({ count: 0 });
    mockLiveTeacherFindFirst.mockResolvedValue(null);
  });

  it("selects affectedAreaSqm and writes 22 m² scope quantities, not the ~236.8 sq-ft value", async () => {
    const { POST } = await import("../route");
    const res = await POST(makeSubmitRequest(), params);
    expect(res.status).toBe(200);

    expect(mockScopeItemCreateMany).toHaveBeenCalled();
    const items = createdScopeItems();
    const quantified = items.filter(
      (item) => item.unit === "m²" && item.quantity != null,
    );
    expect(quantified.length).toBeGreaterThan(0);
    for (const item of quantified) {
      expect(item.quantity).toBeCloseTo(AREA_SQM, 5);
      expect(item.quantity).not.toBeCloseTo(AREA_SQFT, 0);
    }

    const findArgs = mockInspectionFindUnique.mock.calls[0]?.[0] as {
      include: { affectedAreas: { select: { affectedAreaSqm?: boolean } } };
    };
    expect(findArgs.include.affectedAreas.select.affectedAreaSqm).toBe(true);
  });

  it("joins Living Room North Wall readings to the Living room area", async () => {
    const { POST } = await import("../route");
    const res = await POST(makeSubmitRequest(), params);
    expect(res.status).toBe(200);

    expect(mockScopeItemCreateMany).toHaveBeenCalled();
    const items = createdScopeItems();
    const carpetRemoval = items.find((item) => item.itemType === "remove_carpet");
    expect(carpetRemoval).toBeDefined();
    expect(carpetRemoval?.unit).toBe("m²");
  });

  it("scopes each wet material in the room by its own latest reading (RA-8804)", async () => {
    const at = (id: string, minute: number, over: object) => ({
      ...livingRoomReading,
      id,
      unit: null,
      isBaseline: false,
      isMonitoringPoint: true,
      invalidatedAt: null,
      recordedAt: new Date(minute * 60_000),
      ...over,
    });
    const removed = async (readings: unknown[]) => {
      mockScopeItemCreateMany.mockClear();
      mockInspectionFindUnique.mockResolvedValue({
        ...ra7607Inspection,
        moistureReadings: readings,
        affectedAreas: [{ ...livingRoomArea, waterSource: "Clean Water" }],
      });
      const { POST } = await import("../route");
      expect((await POST(makeSubmitRequest(), params)).status).toBe(200);
      return createdScopeItems()
        .map((item) => item.itemType)
        .filter((type) => ["remove_carpet", "demolish_drywall"].includes(type))
        .sort();
    };
    const carpet = at("carpet", 1, { moistureLevel: 40 });
    const wall = at("wall", 2, { surfaceType: "Plasterboard", moistureLevel: 30 });
    expect(await removed([carpet, wall])).toEqual(["demolish_drywall", "remove_carpet"]);
    // A withdrawn reading condemns nothing, but the scale it named still leaves the others unconfirmed.
    const dryWall = at("dry", 2, { surfaceType: "Plasterboard", moistureLevel: 1 });
    expect(await removed([{ ...carpet, invalidatedAt: new Date() }, dryWall])).toEqual([]);
    const described = () => createdScopeItems().find((item) => item.itemType === "remove_carpet")?.description;
    await removed([carpet, { ...wall, unit: "WME", invalidatedAt: new Date() }]);
    expect(described()).toContain("only if another reading confirms it needs removing");
    await removed([carpet]);
    expect(described()).toBe("Remove Affected Carpet");
    // Neither humidity, a reference nor a wall since dried condemns anything.
    expect(
      await removed([
        carpet,
        wall,
        at("humid", 3, { surfaceType: "Plasterboard", location: "Living Room South Wall", moistureLevel: 80, unit: "RH" }),
        at("reference", 4, { surfaceType: "Plasterboard", location: "Living Room East Wall", moistureLevel: 35, isBaseline: true, isMonitoringPoint: false }),
        at("dried", 5, { surfaceType: "Plasterboard", moistureLevel: 8 }),
      ]),
    ).toEqual(["remove_carpet"]);

    // Two rooms on the plan share this name, so the later reading may be of the other one.
    sketchRooms.mockResolvedValue([{ name: "Living Room" }, { name: "Living room" }]);
    expect(await removed([carpet, at("dry", 3, { moistureLevel: 1 })])).toEqual(["remove_carpet"]);
    expect(described()).toContain("only if another reading confirms it needs removing");
    sketchRooms.mockResolvedValue([]);
    expect(await removed([carpet, at("dry", 3, { moistureLevel: 1 })])).toEqual([]);
  });

  it("leaves the job in draft when the plan's rooms can't be read, so it can be submitted again", async () => {
    mockInspectionFindUnique.mockResolvedValue({ ...ra7607Inspection });
    mockInspectionUpdateMany.mockClear();
    sketchRooms.mockRejectedValueOnce(new Error("database is away"));
    const { POST } = await import("../route");
    expect((await POST(makeSubmitRequest(), params)).status).toBe(500);
    expect(mockInspectionUpdateMany).not.toHaveBeenCalled();
    // The same request goes through once the rooms can be read.
    expect((await POST(makeSubmitRequest(), params)).status).toBe(200);
    expect(mockInspectionUpdateMany).toHaveBeenCalled();
  });

  it("black water in one room doesn't take up the dry carpet of a clean one", async () => {
    mockInspectionFindUnique.mockResolvedValue({
      ...ra7607Inspection,
      moistureReadings: [
        { ...livingRoomReading, unit: "PERCENT_MC", moistureLevel: 1, recordedAt: new Date(0) },
        { ...livingRoomReading, id: "mr-2", location: "Bath", unit: "PERCENT_MC", moistureLevel: 1, recordedAt: new Date(0) },
      ],
      affectedAreas: [
        { ...livingRoomArea, waterSource: "Clean Water" },
        { ...livingRoomArea, id: "area-2", roomZoneId: "Bath", affectedAreaSqm: 5, waterSource: "Black Water" },
      ],
    });
    const { POST } = await import("../route");
    expect((await POST(makeSubmitRequest(), params)).status).toBe(200);
    expect(createdScopeItems().find((i) => i.itemType === "remove_carpet")?.quantity).toBe(5);
  });

  it("leaves classifyIICRC on square feet so class stays 2 for this 22 m² fixture", async () => {
    const expected = await classifyIICRC({
      waterSource: livingRoomArea.waterSource,
      affectedSquareFootage: AREA_SQFT,
      moistureReadings: [
        {
          surfaceType: livingRoomReading.surfaceType,
          moistureLevel: livingRoomReading.moistureLevel,
          depth: livingRoomReading.depth,
        },
      ],
      environmentalData,
      timeSinceLoss: livingRoomArea.timeSinceLoss,
    });
    expect(expected.category).toBe("2");
    expect(expected.class).toBe("2");

    const { POST } = await import("../route");
    const res = await POST(makeSubmitRequest(), params);
    expect(res.status).toBe(200);

    expect(mockClassificationCreate).toHaveBeenCalled();
    const saved = mockClassificationCreate.mock.calls[0]?.[0] as {
      data: {
        category: string;
        class: string;
        justification: string;
        confidence: number;
        inputData: string;
      };
    };
    expect(saved.data.category).toBe(expected.category);
    expect(saved.data.class).toBe(expected.class);
    expect(saved.data.justification).toBe(expected.justification);
    expect(saved.data.confidence).toBe(expected.confidence);

    const inputData = JSON.parse(saved.data.inputData) as {
      affectedSquareFootage: number;
    };
    expect(inputData.affectedSquareFootage).toBeCloseTo(AREA_SQFT, 5);
    expect(inputData.affectedSquareFootage).not.toBeCloseTo(AREA_SQM, 0);
  });
});
