import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

const mockAssertTenancy = vi.fn();
const mockClientReach = vi.fn();
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionTenancy: (...a: unknown[]) => mockAssertTenancy(...a),
  resolveClientReach: (...a: unknown[]) => mockClientReach(...a),
}));

const mockFindUnique = vi.fn();
const mockUserFindUnique = vi.fn();
const mockClientFindFirst = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    inspection: { findUnique: (...a: unknown[]) => mockFindUnique(...a) },
    client: { findFirst: (...a: unknown[]) => mockClientFindFirst(...a) },
    user: { findUnique: (...a: unknown[]) => mockUserFindUnique(...a) },
  },
}));

import { getServerSession } from "next-auth";
const mockSession = vi.mocked(getServerSession);

function req() {
  return new NextRequest(
    "http://localhost/api/inspections/i1/report-prefill",
  );
}
const ctx = { params: Promise.resolve({ id: "i1" }) };

const INSPECTION = {
  inspectionNumber: "NIR-2026-09-0007",
  propertyAddress: "12 Wattle Street, Toowoomba QLD",
  propertyPostcode: "4350",
  propertyCountry: "AU",
  inspectionDate: new Date("2026-09-01T23:15:00.000Z"),
  technicianName: "J. Nguyen",
  lossDescription: "Supply line to the dishwasher failed overnight.",
  claimType: "WATER",
  propertyYearBuilt: 1974,
  propertyWallConstruction: "Cavity",
  propertyWallMaterial: "Brick",
  waterDamageClassification: {
    waterCategory: "CAT_2",
    damageClass: "CLASS_3",
    lossSourceType: "APPLIANCE",
  },
  classifications: [],
};

describe("GET /api/inspections/[id]/report-prefill", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUserFindUnique.mockResolvedValue({ organization: { country: "AU" } });
  });

  it("401 when unauthenticated", async () => {
    mockSession.mockResolvedValue(null);
    mockAssertTenancy.mockResolvedValue({
      ok: false,
      status: 401,
      reason: "Unauthorized",
    });
    const { GET } = await import("../report-prefill/route");
    const res = await GET(req(), ctx);
    expect(res.status).toBe(401);
    expect(mockFindUnique).not.toHaveBeenCalled();
  });

  it("404s another tenant's inspection without reading it", async () => {
    // The read must not happen at all: a route that fetches first and filters
    // afterwards leaks through timing and through any later logging of the row.
    mockSession.mockResolvedValue({ user: { id: "u1" } } as never);
    mockAssertTenancy.mockResolvedValue({
      ok: false,
      status: 404,
      reason: "Inspection not found",
    });
    const { GET } = await import("../report-prefill/route");
    const res = await GET(req(), ctx);
    expect(res.status).toBe(404);
    expect(mockFindUnique).not.toHaveBeenCalled();
  });

  it("returns the mapped fields and the count the UI reports", async () => {
    mockSession.mockResolvedValue({ user: { id: "u1" } } as never);
    mockAssertTenancy.mockResolvedValue({ ok: true, data: { id: "i1" } });
    mockFindUnique.mockResolvedValue(INSPECTION);
    const { GET } = await import("../report-prefill/route");
    const res = await GET(req(), ctx);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.inspectionNumber).toBe("NIR-2026-09-0007");
    expect(body.fields.propertyPostcode).toBe("4350");
    expect(body.fields.technicianAttendanceDate).toBe("2026-09-01");
    expect(body.fields.waterCategory).toBe("2");
    expect(body.filled).toHaveLength(Object.keys(body.fields).length);
    // RA-7625: the jurisdiction rides alongside the form fields, not inside.
    expect(body.lawJurisdiction).toBe("AU");
    expect(body.fields).not.toHaveProperty("lawJurisdiction");
  });

  it("an NZ organisation is not hidden by a schema-default AU inspection (RA-7625)", async () => {
    // Inspection.propertyCountry defaults to "AU" and 6011 is a valid AU
    // (WA) and NZ postcode. Generation resolves this job as NZ (RA-7599), so
    // the form's instructions must too.
    mockSession.mockResolvedValue({ user: { id: "u1" } } as never);
    mockAssertTenancy.mockResolvedValue({ ok: true, data: { id: "i1" } });
    mockFindUnique.mockResolvedValue({
      ...INSPECTION,
      propertyAddress: "3 Synthetic Lane, Wellington",
      propertyPostcode: "6011",
      propertyCountry: "AU",
    });
    mockUserFindUnique.mockResolvedValue({ organization: { country: "NZ" } });
    const { GET } = await import("../report-prefill/route");
    const body = await (await GET(req(), ctx)).json();
    expect(body.lawJurisdiction).toBe("NZ");
    expect(mockUserFindUnique.mock.calls[0][0].where).toEqual({ id: "u1" });
  });

  it("reports nothing filled rather than an empty-looking success", async () => {
    // A DRAFT inspection with only its number. `filled: []` is what lets the
    // page say "nothing recorded yet" instead of silently pre-filling nothing
    // and leaving the technician to wonder whether it worked.
    mockSession.mockResolvedValue({ user: { id: "u1" } } as never);
    mockAssertTenancy.mockResolvedValue({ ok: true, data: { id: "i1" } });
    mockFindUnique.mockResolvedValue({
      inspectionNumber: "NIR-2026-09-0008",
      propertyAddress: null,
      propertyPostcode: null,
      inspectionDate: null,
      technicianName: null,
      lossDescription: null,
      claimType: null,
      propertyYearBuilt: null,
      propertyWallConstruction: null,
      propertyWallMaterial: null,
      waterDamageClassification: null,
      classifications: [],
    });
    const { GET } = await import("../report-prefill/route");
    const res = await GET(req(), ctx);
    const body = await res.json();
    expect(body.filled).toEqual(["jobNumber"]);
  });

  it("bounds the classification history it loads", async () => {
    // An inspection reclassified repeatedly must not drag its whole history
    // into a form load.
    mockSession.mockResolvedValue({ user: { id: "u1" } } as never);
    mockAssertTenancy.mockResolvedValue({ ok: true, data: { id: "i1" } });
    mockFindUnique.mockResolvedValue(INSPECTION);
    const { GET } = await import("../report-prefill/route");
    await GET(req(), ctx);
    const select = mockFindUnique.mock.calls[0][0].select;
    expect(select.classifications.take).toBe(20);
    expect(select.classifications.orderBy).toEqual({ createdAt: "desc" });
  });

  it("selects no column the mapping does not read", async () => {
    // The narrow select is the boundary. Widening it here is how a route starts
    // returning more than the page needs.
    mockSession.mockResolvedValue({ user: { id: "u1" } } as never);
    mockAssertTenancy.mockResolvedValue({ ok: true, data: { id: "i1" } });
    mockFindUnique.mockResolvedValue(INSPECTION);
    const { GET } = await import("../report-prefill/route");
    await GET(req(), ctx);
    expect(Object.keys(mockFindUnique.mock.calls[0][0].select).sort()).toEqual([
      // RA-8878: the claim number, the client id (read through the caller's
      // client reach, never returned) and the insurer, for the report form.
      "claimNumber",
      "claimType",
      "classifications",
      "clientId",
      "inspectionDate",
      "inspectionNumber",
      "insurerProfile",
      "insurerTemplateId",
      // RA-8495: the mapping reads the office job number first.
      "jobNumber",
      "lossDescription",
      "propertyAddress",
      "propertyCountry",
      "propertyPostcode",
      "propertyWallConstruction",
      "propertyWallMaterial",
      "propertyYearBuilt",
      "technicianName",
      "waterDamageClassification",
    ]);
  });
});

describe("GET /api/inspections/[id]/report-prefill client, claim and insurer (RA-8878)", () => {
  // Synthetic values only: the repository is public.
  const CLIENT = {
    name: "Example Client Pty Ltd",
    contactPerson: "Sam Example",
    phone: "0400 000 000",
    email: "sam@example.test",
  };
  const LINKED = {
    ...INSPECTION,
    clientId: "client-1",
    claimNumber: "CLM-0001",
    insurerTemplateId: "QBE",
    insurerProfile: { name: "Synthetic Profile Insurer" },
  };
  const REACH = { userId: "reach-sentinel" };

  beforeEach(() => {
    vi.clearAllMocks();
    mockUserFindUnique.mockResolvedValue({ organization: { country: "AU" } });
    mockSession.mockResolvedValue({ user: { id: "u1" } } as never);
    mockAssertTenancy.mockResolvedValue({ ok: true, data: { id: "i1" } });
    mockFindUnique.mockResolvedValue(LINKED);
    mockClientReach.mockResolvedValue({ ok: true, data: REACH });
    mockClientFindFirst.mockResolvedValue(CLIENT);
  });

  async function body() {
    const { GET } = await import("../report-prefill/route");
    const res = await GET(req(), ctx);
    return { status: res.status, json: await res.json() };
  }

  it("returns the client, claim number and insurer for a reachable client", async () => {
    const { status, json } = await body();
    expect(status).toBe(200);
    expect(json.fields).toMatchObject({
      clientName: "Example Client Pty Ltd",
      clientContactDetails: "Sam Example, 0400 000 000, sam@example.test",
      claimReferenceNumber: "CLM-0001",
      insurerName: "QBE Insurance Australia",
    });
    expect(json.unavailable).toBeUndefined();
    expect(JSON.stringify(json)).not.toContain("client-1");
  });

  it("reads the client only through the caller's client reach", async () => {
    await body();
    expect(mockClientFindFirst).toHaveBeenCalledTimes(1);
    const query = mockClientFindFirst.mock.calls[0][0];
    expect(query.where).toEqual({ AND: [{ id: "client-1" }, REACH] });
    expect(query.select).toEqual({ name: true, contactPerson: true, phone: true, email: true });
  });

  it("a client outside the caller's reach gives no client fields; job fields stay", async () => {
    mockClientFindFirst.mockResolvedValue(null);
    const { status, json } = await body();
    expect(status).toBe(200);
    expect(json.fields).not.toHaveProperty("clientName");
    expect(json.fields).not.toHaveProperty("clientContactDetails");
    expect(json.fields.claimReferenceNumber).toBe("CLM-0001");
    expect(json.fields.insurerName).toBe("QBE Insurance Australia");
    expect(json.unavailable).toBeUndefined();
  });

  it("a refused client reach gives no client fields and reads no client", async () => {
    mockClientReach.mockResolvedValue({ ok: false, status: 403, reason: "Forbidden" });
    const { status, json } = await body();
    expect(status).toBe(200);
    expect(json.fields).not.toHaveProperty("clientName");
    expect(mockClientFindFirst).not.toHaveBeenCalled();
    expect(json.unavailable).toBeUndefined();
  });

  it("no linked client reads no client", async () => {
    mockFindUnique.mockResolvedValue({ ...LINKED, clientId: null });
    const { json } = await body();
    expect(json.fields).not.toHaveProperty("clientName");
    expect(mockClientFindFirst).not.toHaveBeenCalled();
  });

  it.each([
    ["the client read throws", () => mockClientFindFirst.mockRejectedValue(new Error("db down"))],
    ["the client reach throws", () => mockClientReach.mockRejectedValue(new Error("db down"))],
  ])("%s: 200, job fields present, client marked unavailable", async (_label, arrange) => {
    arrange();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { status, json } = await body();
    expect(status).toBe(200);
    expect(json.unavailable).toEqual(["client"]);
    expect(json.fields).not.toHaveProperty("clientName");
    expect(json.fields.propertyPostcode).toBe("4350");
    expect(json.fields.claimReferenceNumber).toBe("CLM-0001");
    expect(errors.mock.calls.some((call) => String(call[1]).includes("inspection:report-prefill:client"))).toBe(true);
    errors.mockRestore();
  });

  it("an unknown insurer template logs a warning naming the job and the template", async () => {
    mockFindUnique.mockResolvedValue({ ...LINKED, insurerTemplateId: "NOT_A_TEMPLATE", insurerProfile: null });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { json } = await body();
    expect(json.fields).not.toHaveProperty("insurerName");
    const logged = warn.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(logged).toContain("i1");
    expect(logged).toContain("NOT_A_TEMPLATE");
    warn.mockRestore();
  });

  it("the inspection select carries the client id, never the client relation", async () => {
    await body();
    const select = mockFindUnique.mock.calls[0][0].select;
    expect(select.clientId).toBe(true);
    expect(select).not.toHaveProperty("client");
    expect(select.insurerProfile).toEqual({ select: { name: true } });
  });
});
