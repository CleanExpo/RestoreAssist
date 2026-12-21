import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const inspectionFindUnique = vi.fn();
const generateConsumerReportPdf = vi.fn();
const portalReportRelease = vi.fn();

vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn().mockResolvedValue(null) }));
vi.mock("@/lib/portal/resolve-portal-inspection", () => ({
  resolvePortalAccess: vi.fn().mockResolvedValue({ kind: "inspection", inspectionId: "insp_1", accessMode: "VIEW_ONLY" }),
}));
vi.mock("@/lib/portal/consumer-report", () => ({
  generateConsumerReportPdf: (...a: unknown[]) => generateConsumerReportPdf(...a),
}));
vi.mock("@/lib/portal/report-release", () => ({
  portalReportRelease: (...a: unknown[]) => portalReportRelease(...a),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { inspection: { findUnique: (...a: unknown[]) => inspectionFindUnique(...a) } },
}));

import { GET } from "../route";

const req = () => new NextRequest("http://localhost/api/portal/tok/pdf");
const ctx = { params: Promise.resolve({ token: "tok" }) };

beforeEach(() => {
  vi.clearAllMocks();
  inspectionFindUnique.mockResolvedValue({
    inspectionNumber: "INSP-1",
    propertyAddress: "1 Test St",
    inspectionDate: null,
    status: "COMPLETED",
    technicianName: null,
    affectedAreas: [],
    scopeItems: [],
    report: { id: "r1", workspaceId: "ws_a", title: "Report", status: "COMPLETED", user: { businessName: "Coastal", name: "Owner" } },
  });
  generateConsumerReportPdf.mockResolvedValue(new Uint8Array([37, 80, 68, 70]));
});

describe("portal link report download and the business's payment rule", () => {
  it("holds the report and returns the pay link", async () => {
    portalReportRelease.mockResolvedValue({
      held: true,
      condition: "FULL_PAID",
      message: "Your report will be available once payment is received.",
      payUrl: "/invoices/public/tok_1",
    });
    const res = await GET(req(), ctx);
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({
      error: "Your report will be available once payment is received.",
      payUrl: "/invoices/public/tok_1",
    });
    expect(generateConsumerReportPdf).not.toHaveBeenCalled();
  });

  it("serves the report once released", async () => {
    portalReportRelease.mockResolvedValue({ held: false });
    const res = await GET(req(), ctx);
    expect(res.status).toBe(200);
  });
});
