/**
 * RA-7736: the NIR sync route must hand the contingency to the accounting
 * syncs. The contingency CostEstimate row has no scope item (RA-7708), so a
 * payload built from scope items alone never carried it.
 *
 * Totals are RA-7725's scope and are deliberately not asserted here.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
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
vi.mock("@/lib/integrations/nir-sync-orchestrator", () => ({
  syncNIRToAllConnectedIntegrations: (...a: unknown[]) => syncAll(...a),
  syncNIRToSpecificIntegration: vi.fn(),
}));

import { getServerSession } from "next-auth";
import { resolveUserGstTreatment } from "@/lib/gst/resolve-user-gst";
import { POST } from "../route";

const PRICED = [325, 175, 225, 484, 1050];

function report() {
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
    createdAt: new Date("2026-09-23"),
    inspection: {
      scopeItems: PRICED.map((_, i) => ({
        id: `scope-${i}`,
        description: `Priced line ${i}`,
        itemType: "LABOUR",
        quantity: 1,
        unit: "each",
        justification: null,
      })),
      costEstimates: [
        ...PRICED.map((amount, i) => ({
          scopeItemId: `scope-${i}` as string | null,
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
      ],
      classifications: [],
      inspectionDate: new Date("2026-09-22"),
      technicianName: null,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  (getServerSession as any).mockResolvedValue({ user: { id: "u_1" } });
  (resolveUserGstTreatment as any).mockResolvedValue(getGstTreatment("AU"));
  reportFindUnique.mockResolvedValue(report());
  syncAll.mockResolvedValue([]);
});

describe("POST /api/integrations/nir-sync contingency (RA-7736)", () => {
  it("passes the contingency amount, in cents, to the accounting syncs", async () => {
    const res = await POST(
      new NextRequest("http://localhost/api/integrations/nir-sync", {
        method: "POST",
        body: JSON.stringify({ reportId: "rep-1" }),
      }),
    );
    expect(res.status).toBe(200);
    const payload = syncAll.mock.calls[0][1] as { contingencyExGST?: number };
    expect(payload.contingencyExGST).toBe(27108);
  });
});

const sync = () =>
  POST(
    new NextRequest("http://localhost/api/integrations/nir-sync", {
      method: "POST",
      body: JSON.stringify({ reportId: "rep-1" }),
    }),
  );

/** The report with some of its inspection's scope or estimate changed. */
function given(change: (inspection: ReturnType<typeof report>["inspection"]) => Record<string, unknown>) {
  const base = report();
  reportFindUnique.mockResolvedValue({
    ...base,
    inspection: { ...base.inspection, ...change(base.inspection) },
  });
}

type Sent = { scopeItems: Array<Record<string, number>>; contingencyExGST: number; totalExGST: number };
const sent = () => syncAll.mock.calls[0][1] as Sent;
const added = ({ scopeItems, contingencyExGST }: Sent) =>
  scopeItems.reduce((sum, line) => sum + line.subtotalExGST, contingencyExGST);

it("sends the quantity that was priced, so quantity times price is the subtotal", async () => {
  given(() => ({
    scopeItems: [
      // No quantity of its own: the estimate priced the usual five days.
      { id: "a", description: "Dehumidifier", itemType: "install_dehumidification", quantity: null, unit: null, justification: null },
      // There was no rate for this one.
      { id: "b", description: "Other", itemType: "other", quantity: 3, unit: "each", justification: null },
    ],
    costEstimates: [
      { scopeItemId: "a", description: "Dehumidifier", quantity: 5, unit: "day", rate: 90, subtotal: 450, contingency: 0, total: 450 },
      { scopeItemId: "b", description: "No rate configured: Other", quantity: 3, unit: "each", rate: 0, subtotal: 0, contingency: 0, total: 0 },
    ],
  }));
  expect((await sync()).status).toBe(200);
  expect(sent().scopeItems).toMatchObject([
    { quantity: 5, unit: "day", unitPriceExGST: 9000, subtotalExGST: 45000 },
    { quantity: 3, unit: "each", unitPriceExGST: 0, subtotalExGST: 0 },
  ]);
  for (const item of sent().scopeItems) {
    expect(item.quantity * item.unitPriceExGST).toBe(item.subtotalExGST);
  }
});

it("asks for the selected work only", async () => {
  await sync();
  expect(reportFindUnique.mock.calls[0][0].include.inspection.include.scopeItems).toEqual({
    where: { isSelected: true },
  });
});

it("sends an older estimate, whose lines name no item, with its prices", async () => {
  given(({ costEstimates }) => ({
    costEstimates: costEstimates.map((line) => ({ ...line, scopeItemId: null })),
  }));
  expect((await sync()).status).toBe(200);
  expect(sent().scopeItems.map((line) => line.subtotalExGST)).toEqual(PRICED.map((amount) => amount * 100));
  expect(added(sent())).toBe(sent().totalExGST);
});

it("sends the project manager's charge as a line, so the lines still add up", async () => {
  given(({ costEstimates }) => ({
    costEstimates: [
      ...costEstimates,
      { scopeItemId: null, lineKind: "SPM", description: "Project manager", quantity: 2, unit: "hr", rate: 100, subtotal: 200, contingency: 0, total: 200 },
    ],
  }));
  expect((await sync()).status).toBe(200);
  expect(added(sent())).toBe(sent().totalExGST);
});

it.each([
  ["work taken off since", ({ scopeItems }) => ({ scopeItems: scopeItems.slice(1) })],
  ["work added since", ({ costEstimates }) => ({ costEstimates: costEstimates.slice(1) })],
  ["a description changed since", ({ scopeItems }) => ({
    scopeItems: scopeItems.map((item, i) => (i ? item : { ...item, description: "Other work" })),
  })],
  ["a quantity changed since", ({ scopeItems }) => ({
    scopeItems: scopeItems.map((item, i) => (i ? item : { ...item, quantity: 4 })),
  })],
  ["the estimate saved twice", ({ costEstimates }) => ({ costEstimates: [...costEstimates, ...costEstimates] })],
] satisfies Array<[string, Parameters<typeof given>[0]]>)(
  "sends nothing with %s, and says to estimate again",
  async (_what, change) => {
    given(change);
    const res = await sync();
    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).toContain("Generate the cost estimate again");
    expect(syncAll).not.toHaveBeenCalled();
  },
);
