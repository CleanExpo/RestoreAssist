/**
 * Team activity against a real database: what happened in the period, in the
 * work of this business. Skipped without DATABASE_URL.
 */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";

const h = vi.hoisted(() => ({ userId: "" }));
vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: { id: h.userId } }) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

import { GET } from "../route";

const S = `activity-${Date.now().toString(36)}`;
const day = (ago: number) => new Date(Date.now() - ago * 86_400_000);
const people: string[] = [];
const orgs: string[] = [];

beforeAll(async () => {
  if (!process.env.DATABASE_URL) return;
  const owner = await prisma.user.create({ data: { email: `${S}-owner@test.local`, role: "ADMIN" } });
  const former = await prisma.user.create({ data: { email: `${S}-former@test.local`, role: "ADMIN" } });
  const org = await prisma.organization.create({ data: { name: `${S}-now`, ownerId: owner.id } });
  const before = await prisma.organization.create({ data: { name: `${S}-before`, ownerId: former.id } });
  await prisma.user.update({ where: { id: owner.id }, data: { organizationId: org.id } });
  const technician = await prisma.user.create({
    data: {
      email: `${S}-tech@test.local`, role: "USER", organizationId: org.id,
      organizationLeftId: before.id, organizationLeftAt: day(10),
    },
  });
  h.userId = owner.id;
  people.push(owner.id, former.id, technician.id);
  orgs.push(org.id, before.id);

  const report = (jobNumber: string, createdAt: Date, over: Record<string, unknown> = {}) =>
    prisma.report.create({
      data: {
        jobNumber: `${S}-${jobNumber}`, title: jobNumber, clientName: "Client", propertyAddress: "1 Test St",
        hazardType: "WATER", insuranceType: "HOME", status: "DRAFT", userId: technician.id, createdAt, ...over,
      },
    });
  // Made for the business they left, though changed and finished since.
  await report("theirs", day(12), { status: "COMPLETED", completionDate: day(1), lastEditedAt: day(1) });
  // An export or a summary has saved it since, which is nobody's work.
  await report("ours", day(2), { updatedAt: day(1) });
  await report("sample", day(2), { isSample: true });
  const template = await prisma.formTemplate.create({
    data: {
      userId: technician.id, createdBy: technician.id, name: S, formType: "CUSTOM", category: "JOB_DOCUMENTATION", formSchema: "{}",
    } as never,
  });
  await prisma.interviewSession.createMany({
    data: [day(12), day(3)].map((createdAt, i) => ({
      id: `${S}-interview-${i}`, userId: technician.id, formTemplateId: template.id, userTierLevel: "STANDARD", status: "COMPLETED", createdAt, completedAt: day(1),
    })) as never,
  });
  // Older than the period, but finished in it.
  const old = await prisma.user.create({ data: { email: `${S}-old@test.local`, role: "USER", organizationId: org.id } });
  people.push(old.id);
  await report("finished", day(60), {
    userId: old.id, status: "COMPLETED", completionDate: day(1), lastEditedAt: day(1),
  });
});

afterAll(async () => {
  if (!process.env.DATABASE_URL) return;
  await prisma.interviewSession.deleteMany({ where: { userId: { in: people } } });
  await prisma.formTemplate.deleteMany({ where: { userId: { in: people } } });
  await prisma.report.deleteMany({ where: { userId: { in: people } } });
  await prisma.inspection.deleteMany({ where: { userId: { in: people } } });
  await prisma.user.updateMany({ where: { id: { in: people } }, data: { organizationId: null } });
  await prisma.outboundEmailDelivery.deleteMany({ where: { recipient: { startsWith: S } } });
  await prisma.organization.deleteMany({ where: { id: { in: orgs } } });
  await prisma.user.deleteMany({ where: { id: { in: people } } });
});

interface Feed {
  activities: Array<{ id: string; type: string; description: string; actorId: string; timestamp: string }>;
  total: number;
  remaining: number;
  nextCursor: string | null;
}
const ask = async (query: string): Promise<Feed> => {
  const res = await GET(new NextRequest(`http://localhost/api/team/activity?dateRange=30&${query}`));
  expect(res.status).toBe(200);
  return (await res.json()) as Feed;
};

it.skipIf(!process.env.DATABASE_URL)("shows this business's work in the period, by when it happened", async () => {
  const { activities } = await ask("limit=100");
  const reports = activities.filter((a) => a.type.startsWith("report_")).map((a) => a.description.replace(`${S}-`, ""));
  expect(reports.sort()).toEqual(["completed report finished", "created report ours (WATER)"]);
  expect(activities.filter((a) => a.type === "interview_completed")).toHaveLength(1);
});

it.skipIf(!process.env.DATABASE_URL)("finds every event of the kind asked for, however many newer saves there are", async () => {
  const userId = people[3];
  const row = (n: number) => ({
    id: `${S}-many-${String(n).padStart(4, "0")}`, title: "Many", clientName: "C", propertyAddress: "1 Test St",
    hazardType: "WATER", insuranceType: "HOME", userId, createdAt: day(60),
  });
  await prisma.report.createMany({
    data: [
      // Finished first, then hidden behind more than a page of newer drafts.
      ...Array.from({ length: 30 }, (_, n) => ({
        ...row(n), status: (["COMPLETED", "APPROVED", "ARCHIVED"] as const)[n % 3], completionDate: day(20), lastEditedAt: day(20),
      })),
      ...Array.from({ length: 1100 }, (_, n) => ({ ...row(100 + n), status: "DRAFT" as const, lastEditedAt: day(1) })),
    ],
  });
  const seen: string[] = [];
  let at = "";
  do {
    const { activities, total, remaining, nextCursor } = await ask(
      `activityType=report_completed&userId=${userId}&limit=10${at && `&cursor=${encodeURIComponent(at)}`}`,
    );
    // These and the one finished in the first test, then the one below as well.
    expect(total).toBe(at ? 32 : 31);
    seen.push(...activities.map((a) => a.id));
    // Listed and still to come are the same 31 all the way down.
    expect(seen.length + remaining).toBe(31);
    // Something new at the top moves nobody onto a second page.
    if (!at) {
      await prisma.report.create({
        data: { ...row(99), status: "COMPLETED", completionDate: new Date(), lastEditedAt: new Date() },
      });
    }
    at = nextCursor ?? "";
  } while (at);
  expect(seen).toHaveLength(31);
  expect(new Set(seen).size).toBe(31);
  expect((await ask(`activityType=report_updated&userId=${userId}`)).total).toBe(1100);
});

it.skipIf(!process.env.DATABASE_URL)("names an inspection, and keeps when it was submitted whatever follows", async () => {
  const userId = people[2];
  const submittedAt = day(5);
  await prisma.inspection.create({
    data: {
      inspectionNumber: `${S}-NIR`, propertyAddress: "1 Test St", propertyPostcode: "4000", userId,
      status: "COMPLETED", createdAt: day(6), submittedAt,
    },
  });
  const { activities } = await ask(`userId=${userId}&activityType=inspection_submitted`);
  expect(activities).toMatchObject([
    { description: `submitted inspection ${S}-NIR`, timestamp: submittedAt.toISOString(), actorId: userId },
  ]);
  expect((await ask(`userId=${userId}&activityType=inspection_started`)).activities).toHaveLength(1);
});

it.skipIf(!process.env.DATABASE_URL)("shows nothing for someone outside the team, not everyone's", async () => {
  expect((await ask(`userId=${people[1]}`)).total).toBe(0);
  const one = await ask(`userId=${people[3]}&limit=100`);
  expect(one.total).toBeGreaterThan(0);
  for (const { actorId } of one.activities) expect(actorId).toBe(people[3]);
});

it.skipIf(!process.env.DATABASE_URL)("shows an edit to a report finished before the period, by whoever made it", async () => {
  const userId = people[3];
  const edited = day(4);
  await prisma.report.create({
    data: {
      id: `${S}-edited`, jobNumber: `${S}-edited`, title: "Edited", clientName: "C", propertyAddress: "1 Test St",
      hazardType: "WATER", insuranceType: "HOME", userId, createdAt: day(60), status: "COMPLETED",
      completionDate: day(40), lastEditedAt: edited, lastEditedBy: userId,
    },
  });
  // Past the day the test before filled.
  const older = `cursor=${encodeURIComponent(`${day(3).toISOString()}_`)}x`;
  const events = (await ask(`userId=${userId}&limit=100&${older}`)).activities.filter((a) => a.id.includes(`${S}-edited`));
  expect(events).toMatchObject([{ type: "report_updated", timestamp: edited.toISOString(), actorId: userId }]);
});

it.skipIf(!process.env.DATABASE_URL)("puts an edit down to its editor, not to the report's maker", async () => {
  const [ownerId, , technicianId, makerId] = people;
  const made = day(2);
  const edited = new Date(made.getTime() + 40_000);
  const job = (name: string, over: Record<string, unknown>) =>
    prisma.report.create({
      data: {
        id: `${S}-${name}`, jobNumber: `${S}-${name}`, title: name, clientName: "C", propertyAddress: "1 Test St",
        hazardType: "WATER", insuranceType: "HOME", userId: makerId, createdAt: made, status: "DRAFT", ...over,
      },
    });
  // Forty seconds after it was made is an edit too.
  await job("helped", { lastEditedAt: edited, lastEditedBy: technicianId });
  // The owner isn't one of the people listed, and it isn't the maker's doing.
  await job("owner-helped", { lastEditedAt: edited, lastEditedBy: ownerId });
  const updates = async (userId: string) =>
    (await ask(`activityType=report_updated&limit=100&userId=${userId}&cursor=${encodeURIComponent(`${day(1.5).toISOString()}_x`)}`))
      .activities.filter((a) => a.id.includes("helped"));
  expect(await updates(technicianId)).toMatchObject([
    { actorId: technicianId, timestamp: edited.toISOString(), description: `updated report ${S}-helped (DRAFT)` },
  ]);
  expect(await updates(makerId)).toEqual([]);
  expect(await updates("")).toMatchObject([{ actorId: technicianId }]);
});

it.skipIf(!process.env.DATABASE_URL)("says what is known of each invitation, and when and as what people joined", async () => {
  const [ownerId, , technicianId] = people;
  const organizationId = orgs[0];
  const sender = await prisma.user.create({ data: { email: `${S}-manager@test.local`, role: "MANAGER", organizationId } });
  const joiner = await prisma.user.create({
    data: { email: `${S}-joiner@test.local`, role: "MANAGER", organizationId, createdAt: day(50) },
  });
  people.push(sender.id, joiner.id);
  const invite = (name: string, createdAt: Date, over: Record<string, unknown> = {}) =>
    prisma.userInvite.create({
      data: {
        token: `${S}-${name}-${createdAt.getTime()}`, email: `${S}-${name}@test.local`, role: "USER",
        organizationId, createdById: sender.id, expiresAt: day(-1), createdAt, ...over,
      } as never,
    });
  const delivery = (name: string, status: string, createdAt: Date) =>
    prisma.outboundEmailDelivery.create({
      data: {
        idempotencyKey: `team-invite-new:${sender.id}:${S}-${name}-${createdAt.getTime()}`, kind: "TEAM_INVITE_NEW",
        recipient: `${S}-${name}@test.local`, status, payloadHash: "x", createdAt,
      },
    });
  const soon = (at: Date) => new Date(at.getTime() + 500);
  await invite("sent", day(3));
  await delivery("sent", "SENT", soon(day(3)));
  await invite("failed", day(3));
  await delivery("failed", "FAILED", soon(day(3)));
  await invite("waiting", day(3));
  await delivery("waiting", "AMBIGUOUS", soon(day(3)));
  // The second one's email says nothing of the first's.
  await invite("twice", day(9));
  await invite("twice", day(3));
  await delivery("twice", "SENT", soon(day(3)));
  // Invited as a technician, and made a manager since.
  const usedAt = day(5);
  await invite("joiner", day(6), { usedAt, acceptedUserId: joiner.id, acceptanceProvider: "password" });
  const changed = day(2);
  await invite("joiner", changed, {
    role: "MANAGER", usedAt: changed, createdById: ownerId, acceptanceProvider: "role-change-audit",
  });

  const said = async (type: string, userId = "") =>
    (await ask(`activityType=${type}&userId=${userId}&limit=100`)).activities.map((a) => a.description.replaceAll(`${S}-`, ""));
  expect((await said("invite_sent")).sort()).toEqual([
    "created an invitation for failed@test.local as Technician, but its email wasn't sent",
    "created an invitation for joiner@test.local as Technician",
    "created an invitation for twice@test.local as Technician",
    "created an invitation for waiting@test.local as Technician. Its email isn't confirmed yet",
    "invited sent@test.local as Technician",
    "invited twice@test.local as Technician",
  ]);
  expect((await ask("activityType=invite_accepted")).activities).toMatchObject([
    { actorId: joiner.id, timestamp: usedAt.toISOString(), description: "accepted invitation and joined as Technician" },
  ]);
  expect((await ask(`activityType=member_joined&userId=${joiner.id}`)).activities).toMatchObject([
    { description: "joined the team as Technician", timestamp: usedAt.toISOString() },
  ]);
  // A manager is shown that a technician accepted, whoever invited them.
  const hired = await prisma.user.create({
    data: { email: `${S}-hired@test.local`, role: "USER", organizationId, createdAt: day(4) },
  });
  people.push(hired.id);
  await invite("hired", day(4.5), { usedAt: day(4), acceptedUserId: hired.id, acceptanceProvider: "password" });
  h.userId = sender.id;
  const seen = (await ask("activityType=invite_accepted")).activities;
  h.userId = ownerId;
  expect(seen).toMatchObject([{ actorId: hired.id }]);
  // No invitation on record: the role they have now isn't the one they joined with.
  expect(await said("member_joined", sender.id)).toEqual(["joined the team"]);
  // They came from another business, and nothing says when.
  expect(await said("member_joined", technicianId)).toEqual([]);
});

it.skipIf(!process.env.DATABASE_URL).each([
  "cursor=2", "cursor=2026-99-99T00:00:00.000Z_x", "cursor=2026-02-31T00:00:00.000Z_x",
  "limit=1.5", "limit=7junk", "limit=0", "limit=-1", "limit=NaN", "userId=a&userId=b",
  "dateRange=31", "roleFilter=OWNER", "activityType=everything",
])("refuses %s, which it never offered", async (query) => {
  expect((await GET(new NextRequest(`http://localhost/api/team/activity?${query}`))).status).toBe(400);
});

it.skipIf(!process.env.DATABASE_URL)("keeps someone's earlier work out when they leave as the feed is read", async () => {
  const technicianId = people[2];
  const read = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
  // Between the list of people and what each of them made elsewhere.
  const moved = vi.spyOn(prisma, "$transaction").mockImplementationOnce(((run: (tx: unknown) => unknown, options: unknown) =>
    read(async (tx: typeof prisma) => {
      const findMany = tx.user.findMany.bind(tx.user) as (...a: unknown[]) => Promise<unknown>;
      let first = true;
      const user = new Proxy(tx.user, {
        get: (target, name) =>
          name !== "findMany"
            ? Reflect.get(target, name)
            : async (...args: unknown[]) => {
                const rows = await findMany(...args);
                if (first) {
                  first = false;
                  await prisma.user.update({ where: { id: technicianId }, data: { organizationId: null } });
                }
                return rows;
              },
      });
      return run(new Proxy(tx, { get: (target, name) => (name === "user" ? user : Reflect.get(target, name)) }));
    }, options)) as never);
  try {
    const { activities } = await ask("limit=100&activityType=report_completed");
    expect(activities.map((a) => a.description)).not.toContain(`completed report ${S}-theirs`);
  } finally {
    moved.mockRestore();
    await prisma.user.update({ where: { id: technicianId }, data: { organizationId: orgs[0] } });
  }
});
