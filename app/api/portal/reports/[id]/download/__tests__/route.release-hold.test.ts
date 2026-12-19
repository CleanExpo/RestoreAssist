import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const reportFindFirst = vi.fn();
const generateConsumerReportPdf = vi.fn();
const portalReportRelease = vi.fn();

vi.mock("@/lib/portal/require-client-auth", () => ({
  requireClientAuth: vi.fn().mockResolvedValue({ ok: true, claims: { clientId: "client-1" } }),
}));
vi.mock("@/lib/api-errors", () => ({
  apiError: (_r: unknown, o: { status: number; message: string }) =>
    new Response(JSON.stringify({ error: o.message }), { status: o.status }),
  fromException: () => new Response("e", { status: 500 }),
}));
vi.mock("@/lib/portal/consumer-report", () => ({
  generateConsumerReportPdf: (...a: unknown[]) => generateConsumerReportPdf(...a),
}));
vi.mock("@/lib/portal/report-release", () => ({
  portalReportRelease: (...a: unknown[]) => portalReportRelease(...a),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { report: { findFirst: (...a: unknown[]) => reportFindFirst(...a) } },
}));

import { GET } from "../route";

const req = () => new NextRequest("http://localhost/api/portal/reports/r1/download");
const ctx = { params: Promise.resolve({ id: "r1" }) };

beforeEach(() => {
  vi.clearAllMocks();
  reportFindFirst.mockResolvedValue({
    id: "r1",
    workspaceId: "ws_a",
    title: "Water damage report",
    status: "COMPLETED",
    propertyAddress: "12 Test St",
    createdAt: new Date(),
    reportNumber: "RPT-1",
    user: { businessName: "Coastal", name: "Owner" },
    inspection: { inspectionNumber: "INSP-1", inspectionDate: null, affectedAreas: [], scopeItems: [] },
  });
  generateConsumerReportPdf.mockResolvedValue(new Uint8Array([37, 80, 68, 70]));
});

describe("client account report download and the business's payment rule", () => {
  it("holds the report until payment, without building the PDF", async () => {
    portalReportRelease.mockResolvedValue({
      held: true,
      condition: "DEPOSIT_PAID",
      message: "Your report will be available once your deposit is received.",
      payUrl: "/invoices/public/tok_1",
    });
    const res = await GET(req(), ctx);
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: "Your report will be available once your deposit is received." });
    expect(generateConsumerReportPdf).not.toHaveBeenCalled();
    expect(portalReportRelease).toHaveBeenCalledWith(expect.objectContaining({ id: "r1", workspaceId: "ws_a" }));
  });

  it("serves the report once released", async () => {
    portalReportRelease.mockResolvedValue({ held: false });
    const res = await GET(req(), ctx);
    expect(res.status).toBe(200);
    expect(generateConsumerReportPdf).toHaveBeenCalled();
  });

  it("still only finds reports for the signed-in client", async () => {
    portalReportRelease.mockResolvedValue({ held: false });
    await GET(req(), ctx);
    expect(reportFindFirst.mock.calls[0][0].where).toEqual({ id: "r1", clientId: "client-1" });
  });
});
