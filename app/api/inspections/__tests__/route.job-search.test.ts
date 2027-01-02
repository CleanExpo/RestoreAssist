import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";
import { GET } from "../route";

const { findMany, scope, clientScope, reportScope } = vi.hoisted(() => ({
  findMany: vi.fn().mockResolvedValue([]),
  scope: { AND: [{ OR: [{ userId: "owner" }, { userId: "technician" }] }] },
  clientScope: { AND: [{ OR: [{ userId: "client-reach" }] }] },
  reportScope: { AND: [{ OR: [{ userId: "report-reach" }] }] },
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/get-api-session", () => ({
  getApiSession: async () => ({ user: { id: "owner" } }),
}));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  resolveInspectionReach: async () => ({ ok: true, data: scope }),
  resolveClientReach: async () => ({ ok: true, data: clientScope }),
  resolveReportReach: async () => ({ ok: true, data: reportScope }),
}));
vi.mock("@/lib/auth/redact-money", () => ({
  moneySafe: async (_session: unknown, body: unknown) => body,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { inspection: { findMany, count: async () => 0 } },
}));

it("preserves tenancy when searching job, claim and client details", async () => {
  const response = await GET(new NextRequest("http://localhost/api/inspections?search=Smith"));
  expect(response.status).toBe(200);
  const { where, include } = findMany.mock.calls[0][0];
  const match = { contains: "Smith", mode: "insensitive" };
  expect(where.AND).toEqual(scope.AND);
  expect(where.OR).toEqual(expect.arrayContaining([
    { jobNumber: match },
    { claimNumber: match },
    { client: { is: { AND: [clientScope, { name: match }] } } },
    { report: { is: { AND: [reportScope, { clientName: match }] } } },
  ]));
  // Linked names are never returned: the job's reach does not cover them.
  expect(include).not.toHaveProperty("client");
  expect(include).not.toHaveProperty("report");
});

it("returns job and claim numbers in the mobile selection", async () => {
  const response = await GET(new NextRequest("http://localhost/api/inspections?view=mobile"));
  expect(response.status).toBe(200);
  expect(findMany.mock.lastCall?.[0].select).toMatchObject({
    jobNumber: true,
    claimNumber: true,
  });
});

it("matches typed % and _ literally in the jobs list search", async () => {
  findMany.mockClear();
  await GET(new NextRequest("http://localhost/api/inspections?search=50%25_off"));
  expect(findMany.mock.calls[0][0].where.OR).toEqual(
    expect.arrayContaining([
      { jobNumber: { contains: "50\\%\\_off", mode: "insensitive" } },
    ]),
  );
});

it.each(["limit=0", "limit=-5", "limit=abc", "limit=2.5&page=-1"])(
  "falls back to the usual page size for %s, with or without a cursor",
  async (query) => {
    for (const at of ["", "&cursor=job_1"]) {
      findMany.mockClear();
      findMany.mockResolvedValueOnce([{ id: "job_2" }]);
      const response = await GET(
        new NextRequest(`http://localhost/api/inspections?${query}${at}`),
      );
      expect(response.status).toBe(200);
      expect(findMany.mock.calls[0][0].take).toBe(at ? 21 : 20);
    }
  },
);
