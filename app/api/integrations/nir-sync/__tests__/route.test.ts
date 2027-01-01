/**
 * RA-7725: the accounting sync must not book the contingency as GST.
 *
 * Since RA-7708 the contingency is one CostEstimate row with subtotal 0 and
 * the amount in `contingency` and `total`. Treating Σsubtotal as ex-GST and
 * Σtotal as inc-GST made the difference (the contingency) the "GST".
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { getGstTreatment } from "@/lib/gst-rules";

vi.mock("@/lib/auth/own-records", () =>
  import("@/lib/auth/__tests__/helpers/own-records-current-member"),
);
vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/gst/resolve-user-gst", () => ({
  resolveUserGstTreatment: vi.fn(),
}));

const reportFindUnique = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: { report: { findUnique: (...a: unknown[]) => reportFindUnique(...a) } },
}));

const syncAll = vi.fn();
const syncSpecific = vi.fn();
vi.mock("@/lib/integrations/nir-sync-orchestrator", () => ({
  syncNIRToAllConnectedIntegrations: (...a: unknown[]) => syncAll(...a),
  syncNIRToSpecificIntegration: (...a: unknown[]) => syncSpecific(...a),
}));

import { getServerSession } from "next-auth";
import { resolveUserGstTreatment } from "@/lib/gst/resolve-user-gst";
import { POST } from "../route";

const mockSession = getServerSession as unknown as ReturnType<typeof vi.fn>;
const mockGst = resolveUserGstTreatment as unknown as ReturnType<typeof vi.fn>;

// NIR-2026-09-F1C142 shape: five priced lines (2259.00) + one contingency row.
const PRICED = [325, 175, 225, 484, 1050];
const costEstimates = [
  ...PRICED.map((amount, i) => ({
    scopeItemId: `scope-${i}`,
    description: `Priced line ${i}`,
    quantity: 1,
    unit: "each",
    rate: amount,
    subtotal: amount,
    contingency: 0,
    total: amount,
  })),
  {
    scopeItemId: null,
    description: "Contingency (12%)",
    quantity: 1,
    unit: "job",
    rate: 271.08,
    subtotal: 0,
    contingency: 271.08,
    total: 271.08,
  },
];

function report(inspectionDate: Date | null = new Date("2026-09-22")) {
  return {
    id: "rep-1",
    userId: "u_1",
    client: null,
    clientName: "Client",
    propertyAddress: "1 Test St",
    reportNumber: "NIR-2026-09-F1C142",
    hazardType: "WATER",
    waterCategory: null,
    waterClass: null,
    totalCost: null,
    technicianName: null,
    claimReferenceNumber: null,
    description: null,
    inspectionDate: null,
    technicianAttendanceDate: null,
    createdAt: new Date("2026-09-23"),
    inspection: {
      scopeItems: PRICED.map((_, i) => ({
        id: `scope-${i}`,
        // Priced work in contaminated water: a contingency of 12%.
        itemType: "administration_fee",
        description: `Priced line ${i}`,
        quantity: 1,
        unit: "each",
        justification: "Category 2 water" as string | null,
      })),
      costEstimates,
      classifications: [],
      inspectionDate,
      technicianName: null,
    },
  };
}

function post() {
  return new NextRequest("http://localhost/api/integrations/nir-sync", {
    method: "POST",
    body: JSON.stringify({ reportId: "rep-1" }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSession.mockResolvedValue({ user: { id: "u_1" } });
  reportFindUnique.mockResolvedValue(report());
  syncAll.mockResolvedValue([]);
  syncSpecific.mockResolvedValue({ status: "success" });
});

describe("POST /api/integrations/nir-sync attendance date", () => {
  it.each([undefined, "ascora-1"])(
    "rejects unknown attendance before syncing (target %s)",
    async (targetIntegrationId) => {
      reportFindUnique.mockResolvedValue(report(null));

      const res = await POST(new NextRequest("http://localhost/api/integrations/nir-sync", {
        method: "POST",
        body: JSON.stringify({ reportId: "rep-1", targetIntegrationId }),
      }));

      expect(res.status).toBe(422);
      expect(JSON.stringify(await res.json())).toContain("attendance date");
      expect(syncAll).not.toHaveBeenCalled();
      expect(syncSpecific).not.toHaveBeenCalled();
    },
  );

  it("does not trust a report date when its linked job has unknown attendance", async () => {
    const unknown = report(null);
    unknown.inspectionDate = new Date("2026-09-23");
    reportFindUnique.mockResolvedValue(unknown);

    const res = await POST(post());
    expect(res.status).toBe(422);
    expect(syncAll).not.toHaveBeenCalled();
  });

  it("passes the recorded inspection date rather than report creation time", async () => {
    const known = report();
    known.inspectionDate = new Date("2026-09-23");
    reportFindUnique.mockResolvedValue(known);
    mockGst.mockResolvedValue(getGstTreatment("AU"));
    const res = await POST(post());
    expect(res.status).toBe(200);
    expect(syncAll.mock.calls[0][1].inspectionDate).toEqual(new Date("2026-09-22"));
  });

  it("allows a standalone report with a recorded attendance date", async () => {
    const standalone = { ...report(), inspection: null, technicianAttendanceDate: new Date("2026-09-21") };
    reportFindUnique.mockResolvedValue(standalone);
    mockGst.mockResolvedValue(getGstTreatment("AU"));

    const res = await POST(post());
    expect(res.status).toBe(200);
    expect(syncAll.mock.calls[0][1].inspectionDate).toEqual(new Date("2026-09-21"));
  });
});

describe("POST /api/integrations/nir-sync totals (RA-7725)", () => {
  it.each([
    // ex-GST base = 2259.00 + 271.08 = 2530.08; GST per lib/gst-rules.ts.
    ["AU" as const, 253008, 25301, 278309],
    ["NZ" as const, 253008, 37951, 290959],
  ])(
    "%s: contingency is in the ex-GST base and is never counted as GST",
    async (country, exGst, gst, incGst) => {
      mockGst.mockResolvedValue(getGstTreatment(country));

      const res = await POST(post());
      expect(res.status).toBe(200);

      const payload = syncAll.mock.calls[0][1] as {
        totalExGST: number;
        gstAmount: number;
        totalIncGST: number;
      };
      expect(payload.gstAmount).not.toBe(27108);
      expect(payload.totalExGST).toBe(exGst);
      expect(payload.gstAmount).toBe(gst);
      expect(payload.totalIncGST).toBe(incGst);
    },
  );
});

describe("POST /api/integrations/nir-sync what it is asked and what it sends", () => {
  const ask = (body: string) =>
    POST(new NextRequest("http://localhost/api/integrations/nir-sync", { method: "POST", body }));

  it.each([
    "null", "{not json", "", "[]", '{"reportId":7}', '{"reportId":" "}',
    '{"reportId":"rep-1","targetIntegrationId":""}', '{"reportId":"rep-1","targetIntegrationId":null}',
    '{"reportId":"rep-1","targetIntegrationId":{"not":"x"}}',
  ])("refuses %s, and sends nothing anywhere", async (body) => {
    expect((await ask(body)).status).toBe(400);
    expect(syncAll).not.toHaveBeenCalled();
    expect(syncSpecific).not.toHaveBeenCalled();
  });

  const free = { rate: 0, subtotal: 0, contingency: 0, total: 0 };
  const estimated = (over: Record<string, unknown>) => {
    const job = report();
    job.totalCost = 900 as never;
    job.inspection.scopeItems = job.inspection.scopeItems.slice(0, 1);
    job.inspection.costEstimates = [{ ...costEstimates[0], ...over }];
    reportFindUnique.mockResolvedValue(job);
    mockGst.mockResolvedValue(getGstTreatment("AU"));
  };

  it("sends an estimate of $0 as $0, not the older amount on the report", async () => {
    estimated(free);
    expect((await ask('{"reportId":"rep-1"}')).status).toBe(200);
    expect(syncAll.mock.calls[0][1]).toMatchObject({ totalExGST: 0, gstAmount: 0, totalIncGST: 0 });
  });

  it.each([{ ...free, rate: 50 }, { ...free, total: 50 }])("refuses a $0 estimate whose line says %o", async (over) => {
    estimated(over);
    expect((await ask('{"reportId":"rep-1"}')).status).toBe(409);
    expect(syncAll).not.toHaveBeenCalled();
  });

  it("refuses a total that has no estimate behind it, which may already include GST", async () => {
    const job = report();
    job.totalCost = 900 as never;
    job.inspection.costEstimates = [];
    reportFindUnique.mockResolvedValue(job);
    mockGst.mockResolvedValue(getGstTreatment("AU"));
    expect((await ask('{"reportId":"rep-1"}')).status).toBe(409);
    expect(syncAll).not.toHaveBeenCalled();
  });

  it.each([
    ["AU" as const, "3000", "VIC"],
    ["AU" as const, null, undefined],
    // The same digits are another place in New Zealand.
    ["NZ" as const, "3000", undefined],
  ])("names the state of a job in %s at postcode %s as %s", async (country, propertyPostcode, state) => {
    const job = report();
    reportFindUnique.mockResolvedValue({ ...job, inspection: { ...job.inspection, propertyPostcode } });
    mockGst.mockResolvedValue(getGstTreatment(country));
    expect((await ask('{"reportId":"rep-1"}')).status).toBe(200);
    expect(syncAll.mock.calls[0][1].propertyState).toBe(state);
  });

  it("goes by the address, and the report's own postcode, before an older inspection's", async () => {
    mockGst.mockResolvedValue(getGstTreatment("AU"));
    const job = report();
    for (const [over, state] of [
      [{ propertyAddress: "1 Test St, Brisbane QLD 4000" }, "QLD"],
      [{ propertyAddress: "1 Test St", propertyPostcode: "4000" }, "QLD"],
    ] as const) {
      syncAll.mockClear();
      reportFindUnique.mockResolvedValue({ ...job, ...over, inspection: { ...job.inspection, propertyPostcode: "3000" } });
      expect((await ask('{"reportId":"rep-1"}')).status).toBe(200);
      expect(syncAll.mock.calls[0][1].propertyState).toBe(state);
    }
  });

  it("says that a job has no prices yet, and who its client is", async () => {
    mockGst.mockResolvedValue(getGstTreatment("AU"));
    const job = report();
    reportFindUnique.mockResolvedValue({
      ...job, client: { id: "cl-1", name: "Jo" }, inspection: { ...job.inspection, costEstimates: [] },
    });
    expect((await ask('{"reportId":"rep-1"}')).status).toBe(200);
    expect(syncAll.mock.calls[0][1]).toMatchObject({ priced: false, clientId: "cl-1" });

    reportFindUnique.mockResolvedValue(job);
    await ask('{"reportId":"rep-1"}');
    expect(syncAll.mock.calls[1][1]).toMatchObject({ priced: true, clientId: undefined });
  });

  const closed = new Date("2026-10-02T03:00:00Z");
  it.each([
    ["an estimate", { status: "ESTIMATED", completedAt: null }, { stage: "estimate" }],
    // The date on a report may be its deadline.
    ["an estimate whose report is finished", { status: "ESTIMATED", completedAt: null, report: { status: "COMPLETED", completionDate: closed } }, { stage: "estimate" }],
    ["being billed, after it was opened again", { status: "IN_BILLING", completedAt: closed }, { stage: "work" }],
    ["closed", { status: "CLOSED", completedAt: closed }, { stage: "finished", finishedAt: closed }],
    ["closed, nobody knows when", { status: "CLOSED", completedAt: null }, { stage: "finished" }],
  ])("says how far a job is: %s", async (_, { report: own, ...progress }: Record<string, any>, expected) => {
    mockGst.mockResolvedValue(getGstTreatment("AU"));
    const job = report();
    reportFindUnique.mockResolvedValue({ ...job, ...own, inspection: { ...job.inspection, ...progress } });
    expect((await ask('{"reportId":"rep-1"}')).status).toBe(200);
    const { stage, finishedAt } = syncAll.mock.calls[0][1];
    expect({ stage, ...(finishedAt && { finishedAt }) }).toEqual(expected);
  });

  it("asks for a second delivery only when told to", async () => {
    mockGst.mockResolvedValue(getGstTreatment("AU"));
    await ask('{"reportId":"rep-1"}');
    await ask('{"reportId":"rep-1","sendAgain":"again-01"}');
    await ask('{"reportId":"rep-1","targetIntegrationId":"x","sendAgain":"again-01"}');
    expect(syncAll.mock.calls.map((call) => call[2])).toEqual([undefined, "again-01"]);
    expect(syncSpecific.mock.calls[0].slice(3)).toEqual([undefined, "again-01"]);
  });
});
