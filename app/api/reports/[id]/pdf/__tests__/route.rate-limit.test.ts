import { beforeEach, describe, expect, it, vi } from "vitest";

// RA-8773: the PDF route keeps its own limit (10 PDFs per 5 minutes per
// person) now that the rendering lives in lib/reports/render-report-pdf.ts.
// A planted fault that ignored the limiter's answer passed every test, so
// this file pins it: a limited caller gets the limiter's reply and nothing
// is rendered.
vi.mock("@/lib/auth/redact-money");
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({
  getServerSession: async () => ({ user: { id: "u1" } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  resolveReportFinancialReach: async () => ({ ok: true, data: {} }),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { report: { findFirst: async () => ({ id: "r1" }) } },
}));
vi.mock("@/lib/portal-token", () => ({ verifyInsurerToken: vi.fn() }));
// RA-8847: a share link gets the client copy only; the renderer is told so.
vi.mock("@/lib/report-share/access", () => ({
  verifyReportReaderToken: async (t: string) =>
    t === "good" ? { reportId: "r1" } : null,
}));
const applyRateLimit = vi.fn();
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: (...a: unknown[]) => applyRateLimit(...a),
  getClientIp: () => "1.2.3.4",
}));
const renderReportPdf = vi.fn();
vi.mock("@/lib/reports/render-report-pdf", () => ({
  renderReportPdf: (...a: unknown[]) => renderReportPdf(...a),
}));
vi.mock("@/lib/api-errors", () => ({
  apiError: (_r: unknown, o: { status: number }) =>
    new Response("e", { status: o.status }),
  fromException: () => new Response("e", { status: 500 }),
}));

import { GET } from "../route";

const req = () => new NextRequest("http://localhost/api/reports/r1/pdf");
const ctx = { params: Promise.resolve({ id: "r1" }) };

beforeEach(() => {
  applyRateLimit.mockReset();
  renderReportPdf.mockReset();
  renderReportPdf.mockResolvedValue({
    ok: true,
    bytes: new Uint8Array([37, 80, 68, 70]),
    reportNumber: "RPT-1",
  });
});

describe("GET /api/reports/[id]/pdf rate limit", () => {
  it("a limited caller gets the limiter's reply and nothing is rendered", async () => {
    applyRateLimit.mockResolvedValue(new Response("slow down", { status: 429 }));
    const res = await GET(req(), ctx);
    expect(res.status).toBe(429);
    expect(renderReportPdf).not.toHaveBeenCalled();
  });

  it("control: an allowed caller gets the PDF, limited per person under the pdf prefix", async () => {
    applyRateLimit.mockResolvedValue(null);
    const res = await GET(req(), ctx);
    expect(res.status).toBe(200);
    expect(renderReportPdf).toHaveBeenCalledWith("r1", { clientCopy: false });
    expect(applyRateLimit.mock.calls[0][1]).toEqual({
      windowMs: 5 * 60 * 1000,
      maxRequests: 10,
      prefix: "pdf",
      key: "u1",
    });
  });

  it("a share link asks the renderer for the client copy (RA-8847)", async () => {
    applyRateLimit.mockResolvedValue(null);
    const res = await GET(
      new NextRequest("http://localhost/api/reports/r1/pdf?token=good"),
      ctx,
    );
    expect(res.status).toBe(200);
    expect(renderReportPdf).toHaveBeenCalledWith("r1", { clientCopy: true });
  });
});
