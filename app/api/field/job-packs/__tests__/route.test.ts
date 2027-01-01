/** Gap 2: offline job packs — only jobs the caller may read, nothing priced, no probing. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionReadable: vi.fn(async (_s: unknown, id: string) =>
    id.startsWith("mine")
      ? { ok: true, data: { id, userId: "o", workspaceId: null } }
      : { ok: false, status: 404, reason: "Inspection not found" },
  ),
}));
const findFirst = vi.fn(async ({ where }: any) => ({
  id: where.id,
  inspectionNumber: `NIR-${where.id}`,
  propertyAddress: "1 Example St",
  status: "IN_PROGRESS",
}));
const findMany = vi.fn(async () => [
  { location: "Wall - bathroom", surfaceType: "plasterboard", moistureLevel: 30, depth: "Surface", recordedAt: new Date("2026-12-17T01:00:00Z") },
  { location: "Wall - bathroom", surfaceType: "plasterboard", moistureLevel: 28, depth: "Surface", recordedAt: new Date("2026-12-16T01:00:00Z") },
]);
vi.mock("@/lib/prisma", () => ({
  prisma: { inspection: { findFirst: (a: any) => findFirst(a) }, moistureReading: { findMany: (a: any) => findMany(a) } },
}));

import { getServerSession } from "next-auth";
import { GET } from "../route";

const session = getServerSession as unknown as ReturnType<typeof vi.fn>;
const get = (ids: string) => GET(new NextRequest(`http://localhost/api/field/job-packs?ids=${ids}`));

beforeEach(() => {
  session.mockResolvedValue({ user: { id: "tech" } });
  findFirst.mockClear();
});

describe("GET /api/field/job-packs", () => {
  it("returns packs only for jobs the caller may read, and never reads the others", async () => {
    const res = await get("mine-1,theirs-1,mine-2");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const { data } = await res.json();
    expect(data.packs.map((p: any) => p.id)).toEqual(["mine-1", "mine-2"]);
    expect(findFirst.mock.calls.map((c: any) => c[0].where.id)).toEqual(["mine-1", "mine-2"]);
    expect(data.packs[0].locations).toEqual(["Wall - bathroom"]);
    expect(JSON.stringify(data)).not.toMatch(/price|rate|amount|email|phone/i);
  });

  it("asks the database only for valid readings, newest first, bounded", async () => {
    await get("mine-1");
    const arg = (findMany.mock.calls.at(-1) as any)[0];
    expect(arg.where).toEqual({ inspectionId: "mine-1", invalidatedAt: null });
    expect(arg.take).toBe(20);
  });

  it("refuses no ids, too many ids, and no session", async () => {
    expect((await get("")).status).toBe(400);
    expect((await get(Array.from({ length: 21 }, (_, i) => `mine-${i}`).join(","))).status).toBe(400);
    session.mockResolvedValue(null);
    expect((await get("mine-1")).status).toBe(401);
  });
});
