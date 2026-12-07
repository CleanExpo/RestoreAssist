/**
 * RA-8734 — GET /api/inspections/[id]/insurer-profile opens the job with the
 * organisation read reach (D-023), not the creator-only filter.
 *
 * The Insurer Profile panel is mounted on the job page, so a manager who opens
 * a colleague's job got 404 for the panel. Only the GET widens: the POST that
 * assigns an insurer to the job keeps its owner-only filter (D-028).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { expectRefused } from "@/tests/helpers/expect-refused";

const { getServerSession, userFindUnique, inspectionFindFirst, inspectionFindUnique } =
  vi.hoisted(() => ({
    getServerSession: vi.fn(),
    userFindUnique: vi.fn(),
    inspectionFindFirst: vi.fn(),
    inspectionFindUnique: vi.fn(),
  }));

vi.mock("next-auth", () => ({ getServerSession }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/organization-credits", () => ({
  getMembershipStart: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: userFindUnique, findMany: vi.fn().mockResolvedValue([]) },
    inspection: {
      findFirst: inspectionFindFirst,
      findUnique: inspectionFindUnique,
    },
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
    claimType: "WATER_DAMAGE",
    claimNumber: "CLM-1",
    insurerTemplateId: null,
    insurerProfileId: null,
    inspectionWorkflow: null,
  };
}

/**
 * The job is OWNER's, in ORG. `findFirst` carries the reach filter, so a pinned
 * `where` matches only the owner or the org; the by-id `findUnique` that follows
 * a proven reach answers the row for the id alone, as the database would.
 */
function emulateDatabase() {
  inspectionFindFirst.mockImplementation(async (args: { where: unknown }) => {
    const where = JSON.stringify(args.where);
    const pinned = where.includes('"userId"') || where.includes("organizationId");
    const matches =
      !pinned ||
      where.includes(`"userId":"${OWNER}"`) ||
      where.includes(`"organizationId":"${ORG}"`);
    return matches ? { ...inspectionRow(), userId: OWNER, workspaceId: null } : null;
  });
  inspectionFindUnique.mockImplementation(async () => inspectionRow());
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

const call = (id = "insp_1") =>
  GET(new NextRequest(`http://localhost/api/inspections/${id}/insurer-profile`), {
    params: Promise.resolve({ id }),
  });

describe("insurer-profile GET: read reach for a colleague's job", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    emulateDatabase();
  });

  it("the job's owner gets the profile", async () => {
    signIn(OWNER);
    const res = await call();
    expect(res.status).toBe(200);
    expect((await res.json()).claimNumber).toBe("CLM-1");
  });

  it("a manager in the same organisation gets the profile", async () => {
    signIn("manager-1");
    const res = await call();
    expect(res.status).toBe(200);
    expect((await res.json()).claimNumber).toBe("CLM-1");
  });

  it("a technician in the same organisation gets the profile", async () => {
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

  it("the list of insurers needs a session but no job", async () => {
    signIn("tech-1");
    const res = await call("list");
    expect(res.status).toBe(200);
    expect(Array.isArray((await res.json()).profiles)).toBe(true);
  });
});
