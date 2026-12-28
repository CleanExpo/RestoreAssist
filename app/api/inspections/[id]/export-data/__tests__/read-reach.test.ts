/**
 * RA-8734 — GET /api/inspections/[id]/export-data opens the job with the
 * organisation read reach (D-023), not the creator-only filter.
 *
 * Export PDF is mounted on the job page, so an owner or manager who opens a
 * colleague's job pressed it and got 404. The database is emulated for
 * `inspection.findFirst`: the job belongs to OWNER in ORG, and a `where` that
 * pins a user or an organisation matches only when it names the owner or the
 * owner's organisation.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { expectRefused } from "@/tests/helpers/expect-refused";

const { getServerSession, userFindUnique, inspectionFindFirst } = vi.hoisted(() => ({
  getServerSession: vi.fn(),
  userFindUnique: vi.fn(),
  inspectionFindFirst: vi.fn(),
}));

vi.mock("next-auth", () => ({ getServerSession }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/organization-credits", () => ({
  getMembershipStart: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: userFindUnique, findMany: vi.fn().mockResolvedValue([]) },
    inspection: { findFirst: inspectionFindFirst },
  },
}));

import { GET } from "../route";

const OWNER = "owner-1";
const ORG = "org_1";

const USERS: Record<string, { role: "USER" | "MANAGER" | "ADMIN"; organizationId: string }> = {
  [OWNER]: { role: "ADMIN", organizationId: ORG },
  "manager-1": { role: "MANAGER", organizationId: ORG },
  "tech-1": { role: "USER", organizationId: ORG },
  "other-1": { role: "ADMIN", organizationId: "org_2" },
};

function inspectionRow() {
  return {
    id: "insp_1",
    inspectionNumber: "INS-1",
    status: "COMPLETED",
    propertyAddress: "1 Test St",
    propertyPostcode: "4000",
    inspectionDate: new Date("2026-10-01"),
    createdAt: new Date("2026-10-01"),
    technicianName: "Tech",
    affectedAreas: [],
    moistureReadings: [],
    scopeItems: [],
    classifications: [],
    user: { name: "Owner Name" },
  };
}

/** The job is OWNER's, in ORG. A pinned `where` matches only the owner or the org. */
function emulateDatabase() {
  inspectionFindFirst.mockImplementation(async (args: { where: unknown }) => {
    const where = JSON.stringify(args.where);
    const pinned = where.includes('"userId"') || where.includes("organizationId");
    const matches =
      !pinned ||
      where.includes(`"userId":"${OWNER}"`) ||
      where.includes(`"organizationId":"${ORG}"`);
    return matches ? inspectionRow() : null;
  });
}

function signIn(id: string) {
  getServerSession.mockResolvedValue({ user: { id, role: USERS[id].role } });
  userFindUnique.mockImplementation(async (args: { where: { id: string } }) => {
    const u = USERS[args.where.id];
    return u
      ? {
          ...u,
          email: `${args.where.id}@example.com`,
          organizationLeftAt: null,
          organizationLeftId: null,
        }
      : null;
  });
}

const call = () =>
  GET(new NextRequest("http://localhost/api/inspections/insp_1/export-data"), {
    params: Promise.resolve({ id: "insp_1" }),
  });

describe("export-data GET: read reach for a colleague's job", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    emulateDatabase();
  });

  it("the job's owner gets the export", async () => {
    signIn(OWNER);
    const res = await call();
    expect(res.status).toBe(200);
    expect((await res.json()).inspection.inspectionNumber).toBe("INS-1");
  });

  it("a manager in the same organisation gets the export", async () => {
    signIn("manager-1");
    const res = await call();
    expect(res.status).toBe(200);
    expect((await res.json()).inspection.inspectionNumber).toBe("INS-1");
  });

  it("a technician in the same organisation gets the export", async () => {
    signIn("tech-1");
    const res = await call();
    expect(res.status).toBe(200);
  });

  it("a user in another organisation gets 404", async () => {
    signIn("other-1");
    const res = await call();
    await expectRefused(res, 404, /inspection not found/i);
  });

  it("no session gets 401", async () => {
    getServerSession.mockResolvedValue(null);
    const res = await call();
    await expectRefused(res, 401, /unauthori[sz]ed/i);
  });
});

it("lists a late reading by when it arrived, which the offline queue looks for, and says when it was taken (RA-9362)", async () => {
  const taken = new Date("2026-12-14T03:00:00.000Z");
  const arrived = new Date("2026-12-20T03:00:00.000Z");
  signIn(OWNER);
  inspectionFindFirst.mockResolvedValue({
    ...inspectionRow(),
    moistureReadings: [{ recordedAt: taken, createdAt: arrived, location: "Bedroom", surfaceType: "Timber", moistureLevel: 14 }],
  });
  const { moistureReadings } = await (await call()).json();
  expect(moistureReadings).toMatchObject([{ readingDate: arrived.toISOString(), takenAt: taken.toISOString() }]);
});
