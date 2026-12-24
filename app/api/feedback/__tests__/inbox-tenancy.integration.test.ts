/**
 * WP-01 / walkthrough finding 1 — the feedback inbox stayed inside the business.
 *
 * Every sign-up is given role ADMIN, and the inbox opened for any ADMIN and
 * listed every customer's feedback with names and emails. Real-database test:
 * only the session is faked; the route and Prisma are real. Runs when
 * DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: vi.fn(),
}));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn().mockResolvedValue(null) }));

import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { GET, POST } from "../route";

const HAS_DB = !!process.env.DATABASE_URL;
const S = `wp01-${Date.now().toString(36)}`;
const savedAllowlist = process.env.PLATFORM_SUPPORT_USER_IDS;
const ids = { adminA: "", memberA: "", adminB: "", soloAdmin: "", orgA: "", orgB: "" };

async function inbox(userId: string, inboxMode = true) {
  getServerSession.mockResolvedValue({ user: { id: userId, role: "ADMIN" } });
  const res = await GET(
    new NextRequest(`http://localhost/api/feedback${inboxMode ? "?inbox=1" : ""}`),
  );
  const body = await res.json();
  const items = (body.feedback ?? []) as {
    whatHappened: string | null;
    user?: { email?: string };
  }[];
  return {
    status: res.status,
    texts: items
      .map((f) => f.whatHappened)
      .filter((t): t is string => !!t?.startsWith(S)),
    items,
  };
}

describe.skipIf(!HAS_DB)("feedback inbox tenancy (WP-01)", () => {
  beforeAll(async () => {
    const mk = (n: string, role: "ADMIN" | "USER", organizationId?: string) =>
      prisma.user.create({
        data: { email: `${S}-${n}@test.local`, name: n, role, organizationId },
      });
    const adminA = await mk("adminA", "ADMIN");
    const adminB = await mk("adminB", "ADMIN");
    const orgA = await prisma.organization.create({
      data: { name: `${S}-A`, ownerId: adminA.id },
    });
    const orgB = await prisma.organization.create({
      data: { name: `${S}-B`, ownerId: adminB.id },
    });
    await prisma.user.update({ where: { id: adminA.id }, data: { organizationId: orgA.id } });
    await prisma.user.update({ where: { id: adminB.id }, data: { organizationId: orgB.id } });
    const memberA = await mk("memberA", "USER", orgA.id);
    const soloAdmin = await mk("soloAdmin", "ADMIN");
    Object.assign(ids, {
      adminA: adminA.id, adminB: adminB.id, memberA: memberA.id,
      soloAdmin: soloAdmin.id, orgA: orgA.id, orgB: orgB.id,
    });
    for (const [uid, label, organizationId] of [
      [adminA.id, "A-owner", orgA.id], [memberA.id, "A-member", orgA.id],
      [adminB.id, "B-owner", orgB.id], [soloAdmin.id, "solo", null],
    ] as const) {
      await prisma.feedback.create({
        data: { userId: uid, organizationId, rating: 4, whatHappened: `${S} ${label}` },
      });
    }
  });

  beforeEach(() => {
    delete process.env.PLATFORM_SUPPORT_USER_IDS;
  });

  afterAll(async () => {
    if (savedAllowlist === undefined) delete process.env.PLATFORM_SUPPORT_USER_IDS;
    else process.env.PLATFORM_SUPPORT_USER_IDS = savedAllowlist;
    const all = [ids.adminA, ids.memberA, ids.adminB, ids.soloAdmin];
    const swallow = (p: Promise<unknown>) => p.catch(() => {});
    await swallow(prisma.feedback.deleteMany({ where: { userId: { in: all } } }));
    await swallow(prisma.user.updateMany({ where: { id: { in: all } }, data: { organizationId: null } }));
    await swallow(prisma.organization.deleteMany({ where: { id: { in: [ids.orgA, ids.orgB] } } }));
    await swallow(prisma.user.deleteMany({ where: { id: { in: all } } }));
    await prisma.$disconnect();
  });

  it("business A's owner sees A's feedback (owner and member) and none of B's", async () => {
    const r = await inbox(ids.adminA);
    expect(r.status).toBe(200);
    expect(r.texts.sort()).toEqual([`${S} A-member`, `${S} A-owner`]);
  });

  it("business B's owner sees only B's, with no name or email from A", async () => {
    const r = await inbox(ids.adminB);
    expect(r.texts).toEqual([`${S} B-owner`]);
    const emails = r.items.map((i) => i.user?.email ?? "");
    expect(emails.some((e) => e.includes("adminA") || e.includes("memberA"))).toBe(false);
  });

  it("feedback given for A stays with A when its author works at B", async () => {
    const made = await prisma.feedback.create({
      data: { userId: ids.adminB, organizationId: ids.orgA, whatHappened: `${S} about A` },
    });
    expect((await inbox(ids.adminB)).texts).toEqual([`${S} B-owner`]);
    expect((await inbox(ids.adminA)).texts).toContain(`${S} about A`);
    await prisma.feedback.delete({ where: { id: made.id } });
  });

  it("keeps what someone said after they leave, but not their new name or email", async () => {
    await prisma.user.update({ where: { id: ids.memberA }, data: { organizationId: ids.orgB, name: "New Name" } });
    const from = async (userId: string) =>
      (await inbox(userId)).items.find((i) => i.whatHappened === `${S} A-member`)?.user;
    expect(await from(ids.adminA)).toEqual({ id: ids.memberA, name: "No longer in this business", email: "" });
    // RestoreAssist staff still see who it was.
    process.env.PLATFORM_SUPPORT_USER_IDS = ids.adminB;
    expect(await from(ids.adminB)).toMatchObject({ name: "New Name", email: `${S}-memberA@test.local` });
    delete process.env.PLATFORM_SUPPORT_USER_IDS;
    await prisma.user.update({ where: { id: ids.memberA }, data: { organizationId: ids.orgA, name: "memberA" } });
    expect(await from(ids.adminA)).toEqual({ id: ids.memberA, name: "memberA", email: `${S}-memberA@test.local` });
    // An owner working elsewhere still belongs to the business they own.
    await prisma.user.update({ where: { id: ids.adminA }, data: { organizationId: ids.orgB } });
    await prisma.user.update({ where: { id: ids.memberA }, data: { role: "ADMIN" } });
    const own = (await inbox(ids.memberA)).items.find((i) => i.whatHappened === `${S} A-owner`);
    expect(own?.user).toMatchObject({ email: `${S}-adminA@test.local` });
    await prisma.user.update({ where: { id: ids.memberA }, data: { role: "USER" } });
    await prisma.user.update({ where: { id: ids.adminA }, data: { organizationId: ids.orgA } });
  });

  it("shows feedback that names no business to its author only", async () => {
    const old = await prisma.feedback.create({ data: { userId: ids.memberA, whatHappened: `${S} from before` } });
    await prisma.user.update({ where: { id: ids.memberA }, data: { organizationId: ids.orgB } });
    expect((await inbox(ids.adminB)).texts).toEqual([`${S} B-owner`]);
    expect((await inbox(ids.memberA, false)).texts).toContain(`${S} from before`);
    await prisma.user.update({ where: { id: ids.memberA }, data: { organizationId: ids.orgA } });
    await prisma.feedback.delete({ where: { id: old.id } });
  });

  it("stores only a whole rating", async () => {
    getServerSession.mockResolvedValue({ user: { id: ids.memberA, role: "USER" } });
    const res = await POST(
      new NextRequest("http://localhost/api/feedback", { method: "POST", body: JSON.stringify({ rating: 2.5, whatHappened: "half" }) }),
    );
    expect(res.status).toBe(200);
    const { id } = await res.json();
    expect(await prisma.feedback.findUniqueOrThrow({ where: { id } })).toMatchObject({ rating: null });
    await prisma.feedback.delete({ where: { id } });
  });

  it("puts feedback down to the author's one business, and to none when they have two", async () => {
    const send = async (userId: string) => {
      getServerSession.mockResolvedValue({ user: { id: userId, role: "ADMIN" } });
      const res = await POST(
        new NextRequest("http://localhost/api/feedback", {
          method: "POST",
          body: JSON.stringify({ rating: 4, whatHappened: `sent ${S}` }),
        }),
      );
      const { id } = await res.json();
      const row = await prisma.feedback.findUniqueOrThrow({ where: { id } });
      await prisma.feedback.delete({ where: { id } });
      return row.organizationId;
    };
    expect(await send(ids.memberA)).toBe(ids.orgA);
    expect(await send(ids.adminA)).toBe(ids.orgA);
    await prisma.user.update({ where: { id: ids.adminA }, data: { organizationId: ids.orgB } });
    expect(await send(ids.adminA)).toBeNull();
    // Nor may the business they work in now read it: it may be about the other.
    const unnamed = await prisma.feedback.create({ data: { userId: ids.adminA, whatHappened: `${S} about one of two` } });
    expect((await inbox(ids.adminB)).texts).not.toContain(`${S} about one of two`);
    await prisma.feedback.delete({ where: { id: unnamed.id } });
    await prisma.user.update({ where: { id: ids.adminA }, data: { organizationId: ids.orgA } });
    expect(await send(ids.soloAdmin)).toBeNull();
  });

  it("an owner with no organisation sees only their own", async () => {
    const r = await inbox(ids.soloAdmin);
    expect(r.texts).toEqual([`${S} solo`]);
  });

  it("an allowlisted platform operator still sees every business", async () => {
    process.env.PLATFORM_SUPPORT_USER_IDS = ids.adminA;
    const r = await inbox(ids.adminA);
    expect(r.texts.sort()).toEqual(
      [`${S} A-member`, `${S} A-owner`, `${S} B-owner`, `${S} solo`].sort(),
    );
  });

  it("an allowlist entry does not help someone who is not ADMIN in the database", async () => {
    process.env.PLATFORM_SUPPORT_USER_IDS = ids.memberA;
    const r = await inbox(ids.memberA);
    expect(r.texts).toEqual([`${S} A-member`]);
  });
});
