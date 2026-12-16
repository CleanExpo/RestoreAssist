import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "../route";

const { session, resolveReach, findMany, findReports, findClients } = vi.hoisted(() => ({
  session: { user: { id: "owner" } },
  resolveReach: vi.fn(),
  findMany: vi.fn(),
  findReports: vi.fn(),
  findClients: vi.fn(),
}));
vi.mock("next-auth", () => ({ getServerSession: async () => session }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: async () => null }));
vi.mock("@/lib/auth/redact-money", () => ({
  moneySafe: async (_session: unknown, body: unknown) => body,
}));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  resolveInspectionReach: resolveReach,
  resolveClientReach: async () => ({ ok: true, data: { userId: "client-reach" } }),
  resolveReportReach: async () => ({ ok: true, data: { userId: "report-reach" } }),
  resolveReportFinancialReach: async () => ({ ok: true, data: { userId: "openable-reports" } }),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    inspection: { findMany },
    report: { findMany: findReports },
    client: { findMany: findClients },
  },
}));
vi.mock("@/lib/api-errors", () => ({
  apiError: (_request: unknown, options: { status: number }) =>
    Response.json(options, { status: options.status }),
  fromException: (_request: unknown, error: unknown) => { throw error; },
}));

const scope = { AND: [{ OR: [{ userId: "owner" }, { userId: "technician" }] }] };
const search = () => GET(new NextRequest("http://localhost/api/search?q=%20JOB-42!%20"));

describe("GET /api/search inspection results", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveReach.mockResolvedValue({ ok: true, data: scope });
    findReports.mockResolvedValue([]);
    findClients.mockResolvedValue([]);
    findMany.mockResolvedValue([]);
  });

  it("uses the owner's full reach, including technician-created jobs", async () => {
    expect((await search()).status).toBe(200);
    expect(resolveReach).toHaveBeenCalledWith(session);
    for (const [{ where }] of findMany.mock.calls) {
      expect(where.AND[0]).toBe(scope);
    }
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it("matches job and claim numbers keeping the typed punctuation", async () => {
    await search();
    const match = { contains: "JOB-42!", mode: "insensitive" };
    const exact = { equals: "JOB-42!", mode: "insensitive" };
    expect(findMany.mock.calls[0][0].where.AND[1].OR).toEqual(
      expect.arrayContaining([{ jobNumber: exact }]),
    );
    const partial = findMany.mock.calls[1][0].where.AND[1].OR[1].AND[0].OR;
    expect(partial).toEqual(
      expect.arrayContaining([
        { jobNumber: match },
        { claimNumber: match },
        { client: { is: { AND: [{ userId: "client-reach" }, { name: match }] } } },
        { report: { is: { AND: [{ userId: "report-reach" }, { clientName: match }] } } },
      ]),
    );
  });

  it("looks reports and clients up inside the shared reach, not by userId", async () => {
    await search();
    expect(findReports).toHaveBeenCalledTimes(2);
    expect(findClients).toHaveBeenCalledTimes(2);
    for (const [{ where }] of findReports.mock.calls)
      expect(where.AND[0]).toEqual({ userId: "openable-reports" });
    for (const [{ where }] of findClients.mock.calls)
      expect(where.AND[0]).toEqual({ userId: "client-reach" });
  });

  it("puts an exact client ahead of newer partial matches, once", async () => {
    const client = (id: string, name: string) => ({
      id, name, email: "a@b.test", phone: null, company: null,
    });
    findClients
      .mockResolvedValueOnce([client("old", "JOB-42!")])
      .mockResolvedValueOnce([client("new", "JOB-42! Pty"), client("old", "JOB-42!")]);
    const { results } = await (await search()).json();
    expect(results.clients.map((c: { id: string }) => c.id)).toEqual(["old", "new"]);
  });

  it.each(["-50", "0", "abc"])("ignores limit=%s", async (limit) => {
    const response = await GET(
      new NextRequest(`http://localhost/api/search?q=Smith&limit=${limit}`),
    );
    expect(response.status).toBe(200);
    expect(findMany.mock.calls[0][0].take).toBe(7);
  });

  it("accepts names outside the English alphabet", async () => {
    const response = await GET(
      new NextRequest(`http://localhost/api/search?q=${encodeURIComponent("李明")}`),
    );
    expect(response.status).toBe(200);
    expect(findClients.mock.calls[1][0].where.AND[1].OR).toContainEqual({
      name: { contains: "李明", mode: "insensitive" },
    });
  });

  it("returns the reach failure without querying inspections", async () => {
    resolveReach.mockResolvedValueOnce({ ok: false, status: 403, reason: "Denied" });
    const response = await search();
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "UNAUTHORIZED", message: "Denied" });
    expect(findMany).not.toHaveBeenCalled();
  });

  it("leads with the job number and falls back to the inspection number", async () => {
    findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        id: "a", inspectionNumber: "INS-1", jobNumber: "JOB-42", claimNumber: "C-2",
        propertyAddress: "1 Queen St", technicianName: "Sam",
      },
      {
        id: "b", inspectionNumber: "INS-2", jobNumber: null, claimNumber: null,
        propertyAddress: "42 Job St", technicianName: null,
      },
    ]);
    const { results } = await (await search()).json();
    expect(results.inspections).toMatchObject([
      {
        title: "JOB-42",
        description: "INS-1 - Claim C-2 - 1 Queen St - Sam",
        metadata: { jobNumber: "JOB-42", claimNumber: "C-2" },
        rank: 0.1,
      },
      { title: "INS-2", description: "42 Job St" },
    ]);
  });

  it("matches typed % and _ literally", async () => {
    await GET(new NextRequest("http://localhost/api/search?q=50%25_off"));
    const partial = findMany.mock.calls[1][0].where.AND[1].OR[0].OR;
    expect(partial).toEqual(
      expect.arrayContaining([
        { jobNumber: { contains: "50\\%\\_off", mode: "insensitive" } },
      ]),
    );
  });

  it("refuses a search over 100 characters instead of truncating it", async () => {
    const response = await GET(
      new NextRequest(`http://localhost/api/search?q=${"a".repeat(101)}`),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      message: "Search is limited to 100 characters.",
    });
    expect(findMany).not.toHaveBeenCalled();
  });
});
