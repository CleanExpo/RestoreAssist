/**
 * RA-8350: a stored file address only opens for the business that owns it.
 *
 * Both routes used to check only that someone was signed in, then redirect to
 * whatever `path` said: another business's photo, or any outside website.
 * Real-database test: only the session is faked; the routes and Prisma are
 * real. Runs when DATABASE_URL is set (npm run test:db).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { GET as getFile } from "../file/route";
import { GET as getThumbnail } from "../thumbnail/route";

const HAS_DB = !!process.env.DATABASE_URL;
const S = `ra8350-${Date.now().toString(36)}`;
const PATH_A = `inspection-photos/${S}-a/job/photo`;
const PATH_B = `inspection-photos/${S}-b/job/photo`;
const LEGACY_A = `https://res.cloudinary.com/demo-cloud/image/upload/v1/${S}_a/pic.jpg`;
const STORED_OUTSIDE_A = `https://evil.example/${S}.jpg`;

const users = {
  ownerA: "",
  colleagueA: "",
  removedA: "",
  invitedA: "",
  suspendedA: "",
  ownerB: "",
};
type Who = keyof typeof users;
type MemberStatus = "ACTIVE" | "INVITED" | "SUSPENDED" | "REMOVED";
const workspaceIds: string[] = [];

async function createBusiness(
  key: "a" | "b",
  ownerId: string,
  members: { userId: string; status: MemberStatus }[],
  paths: string[],
) {
  const workspace = await prisma.workspace.create({
    data: {
      name: `${S}-${key}`,
      slug: `${S}-${key}`,
      ownerId,
      status: "READY",
      members: { create: members },
    },
  });
  workspaceIds.push(workspace.id);
  const inspection = await prisma.inspection.create({
    data: {
      inspectionNumber: `${S}-${key}`,
      propertyAddress: "1 Test St",
      propertyPostcode: "4000",
      userId: ownerId,
    },
  });
  for (const storagePath of paths) {
    await prisma.mediaAsset.create({
      data: {
        workspaceId: workspace.id,
        inspectionId: inspection.id,
        originalFilename: "photo.jpg",
        mimeType: "image/jpeg",
        fileSize: 1,
        storagePath,
      },
    });
  }
}

describe.skipIf(!HAS_DB)("stored media delivery tenancy (RA-8350)", () => {
  beforeAll(async () => {
    for (const who of Object.keys(users) as Who[]) {
      const user = await prisma.user.create({
        // Every business owner who signs up is an ADMIN of their own business,
        // so the role must not open another business's files.
        data: { email: `${S}-${who}@test.local`, name: who, role: "ADMIN" },
      });
      users[who] = user.id;
    }
    await createBusiness(
      "a",
      users.ownerA,
      [
        { userId: users.ownerA, status: "ACTIVE" },
        { userId: users.colleagueA, status: "ACTIVE" },
        { userId: users.removedA, status: "REMOVED" },
        { userId: users.invitedA, status: "INVITED" },
        { userId: users.suspendedA, status: "SUSPENDED" },
      ],
      [PATH_A, LEGACY_A, STORED_OUTSIDE_A],
    );
    await createBusiness(
      "b",
      users.ownerB,
      [{ userId: users.ownerB, status: "ACTIVE" }],
      [PATH_B],
    );
  });

  beforeEach(() => {
    vi.stubEnv("CLOUDINARY_CLOUD_NAME", "demo-cloud");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    const all = Object.values(users).filter(Boolean);
    await prisma.mediaAsset.deleteMany({ where: { workspaceId: { in: workspaceIds } } });
    await prisma.inspection.deleteMany({ where: { userId: { in: all } } });
    await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    await prisma.user.deleteMany({ where: { id: { in: all } } });
    await prisma.$disconnect();
  });

  describe.each([
    ["file", getFile],
    ["thumbnail", getThumbnail],
  ] as const)("GET /api/storage/%s", (name, GET) => {
    async function open(who: Who, path: string) {
      getServerSession.mockResolvedValue({ user: { id: users[who], role: "ADMIN" } });
      const res = await GET(
        new NextRequest(`http://localhost/api/storage/${name}?path=${encodeURIComponent(path)}`),
      );
      return { status: res.status, location: res.headers.get("location") };
    }
    const REFUSED = { status: 404, location: null };

    it.each(["ownerA", "colleagueA"] as const)(
      "opens the business's own photo for %s",
      async (who) => {
        const r = await open(who, PATH_A);
        expect(r.status).toBe(302);
        expect(new URL(r.location ?? "").hostname).toBe("res.cloudinary.com");
        expect(r.location?.endsWith(`/${PATH_A}`)).toBe(true);
      },
    );

    it("opens an older photo stored as a full image host address", async () => {
      const r = await open("ownerA", LEGACY_A);
      expect(r.status).toBe(302);
      expect(r.location?.endsWith(`/v1/${S}_a/pic.jpg`)).toBe(true);
    });

    it("refuses another business's photo, in both directions", async () => {
      expect(await open("ownerA", PATH_B)).toEqual(REFUSED);
      expect(await open("ownerB", PATH_A)).toEqual(REFUSED);
      expect(await open("ownerB", LEGACY_A)).toEqual(REFUSED);
    });

    it.each(["removedA", "invitedA", "suspendedA"] as const)(
      "refuses someone who is not an active member: %s",
      async (who) => {
        expect(await open(who, PATH_A)).toEqual(REFUSED);
      },
    );

    it("refuses an outside website and a file nobody stored", async () => {
      expect(await open("ownerA", "https://evil.example/login")).toEqual(REFUSED);
      expect(await open("ownerA", `inspection-photos/${S}-a/job/unknown`)).toEqual(REFUSED);
    });

    it("refuses near misses of a stored path", async () => {
      expect(await open("ownerA", PATH_A.toUpperCase())).toEqual(REFUSED);
      expect(await open("ownerA", `/${PATH_A}`)).toEqual(REFUSED);
      expect(await open("ownerA", "%")).toEqual(REFUSED);
    });

    it("does not redirect to an outside website even when it is the stored value", async () => {
      const r = await open("ownerA", STORED_OUTSIDE_A);
      expect(r).toEqual({ status: 422, location: null });
    });
  });
});
