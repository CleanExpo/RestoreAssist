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
  await report("theirs", day(12), { status: "COMPLETED", completionDate: day(1) });
  const made = day(2);
  await report("ours", made, { updatedAt: made });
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
  await report("finished", day(60), { userId: old.id, status: "COMPLETED", completionDate: day(1) });
});

afterAll(async () => {
  if (!process.env.DATABASE_URL) return;
  await prisma.interviewSession.deleteMany({ where: { userId: { in: people } } });
  await prisma.formTemplate.deleteMany({ where: { userId: { in: people } } });
  await prisma.report.deleteMany({ where: { userId: { in: people } } });
  await prisma.user.updateMany({ where: { id: { in: people } }, data: { organizationId: null } });
  await prisma.organization.deleteMany({ where: { id: { in: orgs } } });
  await prisma.user.deleteMany({ where: { id: { in: people } } });
});

it.skipIf(!process.env.DATABASE_URL)("shows this business's work in the period, by when it happened", async () => {
  const res = await GET(new NextRequest("http://localhost/api/team/activity?dateRange=30&limit=100"));
  expect(res.status).toBe(200);
  const { activities } = (await res.json()) as { activities: Array<{ type: string; description: string }> };
  const reports = activities.filter((a) => a.type.startsWith("report_")).map((a) => a.description.replace(`${S}-`, ""));
  expect(reports.sort()).toEqual(["completed report finished", "created report ours (WATER)"]);
  expect(activities.filter((a) => a.type === "interview_completed")).toHaveLength(1);
});
