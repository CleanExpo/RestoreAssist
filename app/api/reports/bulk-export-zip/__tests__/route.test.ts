/**
 * RA-8773: POST /api/reports/bulk-export-zip.
 *
 * The route used to ask the app for each PDF over HTTP without the sign-in
 * cookie, was refused every time, and answered "PDF generation failed". The
 * RA-7451 test that lived here replaced `fetch` with one that always returned
 * a PDF, so it could not see the refusal. It is replaced by the first test
 * below: the ZIP is made with `fetch` set to throw.
 *
 * What is real here: the route, the archive (lib/reports/build-reports-zip.ts
 * and archiver), the summary header. What is a stand-in: the session, the
 * database, the renderer (its own tests are in app/api/reports/[id]/pdf).
 * The price rule for a technician is run for real, against real user rows,
 * in app/api/inspections/__tests__/technician-no-money.test.ts.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

vi.mock("@/lib/auth/redact-money");
const getServerSession = vi.fn();
vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

const REACH = { AND: [{ OR: [{ userId: "reach-user" }] }] };
const resolveReportFinancialReach = vi.fn();
vi.mock("@/lib/auth/assert-tenancy", () => ({
  resolveReportFinancialReach: (...a: unknown[]) => resolveReportFinancialReach(...a),
}));
const hasActiveSubscription = vi.fn();
vi.mock("@/lib/billing/subscription-gate", () => ({
  hasActiveSubscription: (...a: unknown[]) => hasActiveSubscription(...a),
}));
const applyRateLimit = vi.fn();
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: (...a: unknown[]) => applyRateLimit(...a),
}));
const reportFindMany = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: { report: { findMany: (...a: unknown[]) => reportFindMany(...a) } },
}));
const renderReportPdf = vi.fn();
vi.mock("@/lib/reports/render-report-pdf", () => ({
  MAX_REPORT_PDF_BYTES: 60 * 1024 * 1024,
  renderReportPdf: (...a: unknown[]) => renderReportPdf(...a),
}));
vi.mock("@/lib/api-errors", () => ({
  apiError: (_req: unknown, opts: { message: string; status: number }) =>
    new Response(JSON.stringify({ error: opts.message }), {
      status: opts.status,
      headers: { "content-type": "application/json" },
    }),
  fromException: () =>
    new Response(JSON.stringify({ error: "server" }), { status: 500 }),
}));

import { POST } from "../route";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import { readBulkZipSummary } from "@/lib/reports/bulk-zip-summary";
import { readZip } from "@/lib/reports/__tests__/read-zip";

const fetchMock = vi.fn();

function post(body: unknown) {
  return new NextRequest("http://example.test/api/reports/bulk-export-zip", {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const row = (n: number, over: Record<string, unknown> = {}) => ({
  id: `r${n}`,
  reportNumber: `R-${n}`,
  clientName: "Acme",
  ...over,
});

const pdfOf = (id: string) => ({
  ok: true as const,
  bytes: new TextEncoder().encode(`%PDF ${id}`),
  reportNumber: null,
});

async function zipOf(res: Response) {
  return readZip(new Uint8Array(await res.arrayBuffer()));
}

/** Nothing past the access checks may run for a refused caller. */
function expectNothingRead() {
  expect(reportFindMany).not.toHaveBeenCalled();
  expect(renderReportPdf).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockImplementation(() => {
    throw new Error("the ZIP route must not make an HTTP call");
  });
  vi.stubGlobal("fetch", fetchMock);
  getServerSession.mockResolvedValue({ user: { id: "u1" } });
  resolveReportFinancialReach.mockResolvedValue({ ok: true, data: REACH });
  hasActiveSubscription.mockResolvedValue(true);
  applyRateLimit.mockResolvedValue(null);
  reportFindMany.mockResolvedValue([row(1)]);
  renderReportPdf.mockImplementation(async (id: string) => pdfOf(id));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("criterion 1: the ZIP route makes no HTTP call", () => {
  it("makes the ZIP of one report with fetch set to throw", async () => {
    const res = await POST(post({ ids: ["r1"] }));
    expect(res.status, await res.clone().text()).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.headers.get("Content-Type")).toBe("application/zip");
    expect(res.headers.get("Content-Disposition")).toMatch(
      /^attachment; filename="RestoreAssist_PDFs_[\d-]+_\d+\.zip"$/,
    );
    const entries = await zipOf(res);
    expect(entries.map((e) => e.name)).toEqual(["R-1_Acme.pdf"]);
    expect(entries[0].data.toString()).toBe("%PDF r1");
    expect(renderReportPdf).toHaveBeenCalledWith("r1");
  });

  it("the route source has no fetch call and no base address", () => {
    const src = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "route.ts"),
      "utf8",
    );
    expect(src).not.toMatch(/\bfetch\s*\(/);
    expect(src).not.toMatch(/getAppUrl|NEXT_PUBLIC_APP_URL|localhost|127\.0\.0\.1/);
    expect(src).toMatch(/renderReportPdf/);
  });
});

describe("criterion 3: the download route's checks, before any rendering", () => {
  it("no session: 401", async () => {
    getServerSession.mockResolvedValue(null);
    const res = await POST(post({ ids: ["r1"] }));
    expect(res.status).toBe(401);
    expectNothingRead();
  });

  it("a caller who may not see prices (a technician): 403", async () => {
    vi.mocked(assertMoneyViewer).mockResolvedValueOnce({
      ok: false,
      status: 403,
      reason: "Only an owner or manager can see prices",
    });
    const res = await POST(post({ ids: ["r1"] }));
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("Only an owner or manager can see prices");
    expect(hasActiveSubscription).not.toHaveBeenCalled();
    expectNothingRead();
  });

  // Founder ruling 17/12/2026: a self-hosted copy has a licence, not a plan on
  // the shared deployment, and exporting works even when the licence is unpaid.
  it("a self-hosted copy exports without a shared-hosting plan", async () => {
    vi.stubEnv("SELF_HOSTED", "true");
    try {
      hasActiveSubscription.mockResolvedValue(false);
      const res = await POST(post({ ids: ["r1"] }));
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("application/zip");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("no active subscription: 402", async () => {
    hasActiveSubscription.mockResolvedValue(false);
    const res = await POST(post({ ids: ["r1"] }));
    expect(res.status).toBe(402);
    expect(hasActiveSubscription).toHaveBeenCalledWith("u1");
    expectNothingRead();
  });

  it("the financial reach refuses: its status, nothing read", async () => {
    resolveReportFinancialReach.mockResolvedValue({
      ok: false,
      status: 401,
      reason: "No workspace",
    });
    const res = await POST(post({ ids: ["r1"] }));
    expect(res.status).toBe(401);
    expectNothingRead();
  });

  it("reads only reports inside the financial reach, in one query", async () => {
    await POST(post({ ids: ["r1", "r2"] }));
    expect(reportFindMany).toHaveBeenCalledTimes(1);
    expect(reportFindMany.mock.calls[0][0].where).toEqual({
      AND: [{ id: { in: ["r1", "r2"] } }, REACH],
    });
  });

  it("a colleague's report inside the reach is included (no creator-only filter)", async () => {
    reportFindMany.mockResolvedValue([row(1, { userId: "colleague" })]);
    const res = await POST(post({ ids: ["r1"] }));
    expect(res.status).toBe(200);
    expect(JSON.stringify(reportFindMany.mock.calls[0][0].where)).not.toContain('"userId":"u1"');
  });

  it("another business's report: not included, not rendered, not named", async () => {
    // The reach query does not return r2 (it belongs to another business).
    reportFindMany.mockResolvedValue([row(1)]);
    const res = await POST(post({ ids: ["r1", "r2"] }));
    expect(res.status).toBe(200);
    expect(renderReportPdf.mock.calls.map((c) => c[0])).toEqual(["r1"]);
    const summary = readBulkZipSummary(res.headers)!;
    expect(summary).toEqual({ requested: 2, included: 1, failed: [], notAvailable: 1 });
    const entries = await zipOf(res);
    expect(entries.map((e) => e.name)).toEqual(["R-1_Acme.pdf", "MISSING-REPORTS.txt"]);
    const everything = JSON.stringify(summary) + entries[1].data.toString();
    expect(everything).not.toContain("r2");
    expect(everything).toContain("1 report could not be found, or you do not have access to it.");
  });

  it("nothing inside the reach: 404, nothing rendered", async () => {
    reportFindMany.mockResolvedValue([]);
    const res = await POST(post({ ids: ["other-business-report"] }));
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("other-business-report");
    expect(renderReportPdf).not.toHaveBeenCalled();
  });
});

describe("criterion 4: a partial ZIP is never silent", () => {
  it("1 of 2 PDFs fails: the reply and the ZIP both name the missing report", async () => {
    reportFindMany.mockResolvedValue([row(1), row(2)]);
    renderReportPdf.mockImplementation(async (id: string) =>
      id === "r2" ? { ok: false, reason: "not-found" } : pdfOf(id),
    );
    const res = await POST(post({ ids: ["r1", "r2"] }));
    expect(res.status).toBe(200);
    expect(readBulkZipSummary(res.headers)).toEqual({
      requested: 2,
      included: 1,
      failed: [{ label: "R-2 (Acme)", reason: "the report no longer exists" }],
      notAvailable: 0,
    });
    const entries = await zipOf(res);
    expect(entries.map((e) => e.name)).toEqual(["R-1_Acme.pdf", "MISSING-REPORTS.txt"]);
    expect(entries[1].data.toString()).toContain("- R-2 (Acme): the report no longer exists");
  });

  it("a complete ZIP says so and holds no missing list", async () => {
    reportFindMany.mockResolvedValue([row(1), row(2)]);
    const res = await POST(post({ ids: ["r1", "r2"] }));
    expect(readBulkZipSummary(res.headers)).toEqual({
      requested: 2,
      included: 2,
      failed: [],
      notAvailable: 0,
    });
    expect((await zipOf(res)).map((e) => e.name)).toEqual(["R-1_Acme.pdf", "R-2_Acme.pdf"]);
  });

  it("no PDF could be made: 500 that names every report and leaks no error text", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    reportFindMany.mockResolvedValue([row(1), row(2)]);
    renderReportPdf.mockRejectedValue(new Error("secret database detail"));
    const res = await POST(post({ ids: ["r1", "r2"] }));
    error.mockRestore();
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("PDF generation failed");
    expect(body.failedReports).toEqual([
      { label: "R-1 (Acme)", reason: "the PDF could not be generated" },
      { label: "R-2 (Acme)", reason: "the PDF could not be generated" },
    ]);
    expect(JSON.stringify(body)).not.toContain("secret");
  });
});

describe("criterion 5: 25 reports in one request, on the route's own limit", () => {
  it("25 reports: all in the ZIP, at most 2 rendered at a time, the single-PDF limit untouched", async () => {
    const rows = Array.from({ length: 25 }, (_, i) => row(i + 1));
    reportFindMany.mockResolvedValue(rows);
    let running = 0;
    let peak = 0;
    renderReportPdf.mockImplementation(async (id: string) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 1));
      running--;
      return pdfOf(id);
    });
    const res = await POST(post({ ids: rows.map((r) => r.id) }));
    expect(res.status).toBe(200);
    expect(readBulkZipSummary(res.headers)).toMatchObject({ requested: 25, included: 25 });
    expect(await zipOf(res)).toHaveLength(25);
    expect(peak).toBe(2);
    // One limiter call for the whole request, under the route's own prefix.
    expect(applyRateLimit).toHaveBeenCalledTimes(1);
    expect(applyRateLimit.mock.calls[0][1]).toEqual({
      windowMs: 60 * 60 * 1000,
      maxRequests: 10,
      prefix: "bulk-export-zip",
      key: "u1",
    });
  });

  it("26 reports: 400, nothing rendered", async () => {
    const ids = Array.from({ length: 26 }, (_, i) => `r${i + 1}`);
    const res = await POST(post({ ids }));
    expect(res.status).toBe(400);
    expect((await res.json()).message).toContain("Maximum 25 reports");
    expectNothingRead();
  });

  it("the same id sent twice counts once", async () => {
    const res = await POST(post({ ids: ["r1", "r1"] }));
    expect(res.status).toBe(200);
    expect(reportFindMany.mock.calls[0][0].where.AND[0]).toEqual({ id: { in: ["r1"] } });
    expect(readBulkZipSummary(res.headers)).toMatchObject({ requested: 1, included: 1 });
  });

  it("over the route's limit: the limiter's reply, nothing read", async () => {
    applyRateLimit.mockResolvedValue(new Response("slow down", { status: 429 }));
    const res = await POST(post({ ids: ["r1"] }));
    expect(res.status).toBe(429);
    expectNothingRead();
  });

  it("a refused caller does not spend the limit", async () => {
    hasActiveSubscription.mockResolvedValue(false);
    await POST(post({ ids: ["r1"] }));
    expect(applyRateLimit).not.toHaveBeenCalled();
  });
});

describe("criterion 7: two reports with one name both end up in the ZIP", () => {
  it("same number and client, and no number", async () => {
    reportFindMany.mockResolvedValue([
      row(1, { reportNumber: "R-1" }),
      row(2, { reportNumber: "R-1" }),
      row(3, { reportNumber: null }),
      row(4, { reportNumber: null }),
    ]);
    const res = await POST(post({ ids: ["r1", "r2", "r3", "r4"] }));
    const entries = await zipOf(res);
    expect(entries.map((e) => e.name)).toEqual([
      "R-1_Acme.pdf",
      "R-1_Acme_2.pdf",
      "report_Acme.pdf",
      "report_Acme_2.pdf",
    ]);
    expect(entries.map((e) => e.data.toString())).toEqual([
      "%PDF r1",
      "%PDF r2",
      "%PDF r3",
      "%PDF r4",
    ]);
  });
});

describe("criterion 8: pdfType is gone", () => {
  it("a request without pdfType is accepted", async () => {
    const res = await POST(post({ ids: ["r1"] }));
    expect(res.status).toBe(200);
  });

  it("the route does not read pdfType", () => {
    const src = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "route.ts"),
      "utf8",
    );
    expect(src).not.toMatch(/pdfType/);
  });
});

describe("request shape", () => {
  it.each([
    ["no ids", {}],
    ["an empty list", { ids: [] }],
    ["ids that are not text", { ids: [1, 2] }],
    ["an empty id", { ids: [""] }],
    ["ids that are not a list", { ids: "r1" }],
  ])("%s: 400, nothing read", async (_name, body) => {
    const res = await POST(post(body));
    expect(res.status).toBe(400);
    expectNothingRead();
  });

  it("a body that is not JSON: 400", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await POST(post("{nope"));
    error.mockRestore();
    expect(res.status).toBe(400);
    expectNothingRead();
  });
});
