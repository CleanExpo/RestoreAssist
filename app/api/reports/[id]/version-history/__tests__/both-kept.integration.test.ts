/** Two entries saved at the same moment, against a real database. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";

const h = vi.hoisted(() => ({ userId: "" }));
vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: { id: h.userId } }) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

import { POST } from "../route";
import { PUT } from "../../route";
import { saveEdit } from "@/lib/reports/record-edit";

const HAS_DB = !!process.env.DATABASE_URL;
let id = "";

beforeAll(async () => {
  if (!HAS_DB) return;
  const user = await prisma.user.create({ data: { email: `history-${Date.now()}@test.local`, role: "ADMIN" } });
  h.userId = user.id;
  ({ id } = await prisma.report.create({
    data: {
      title: "T", clientName: "C", propertyAddress: "1 Test St", hazardType: "WATER", insuranceType: "HOME",
      status: "DRAFT", userId: user.id,
    },
  }));
});
afterAll(async () => {
  if (!HAS_DB) return;
  await prisma.report.deleteMany({ where: { userId: h.userId } });
  await prisma.user.deleteMany({ where: { id: h.userId } });
});

it.skipIf(!HAS_DB)("keeps every entry, each with its own version", async () => {
  const add = (action: string) =>
    POST(
      new NextRequest("http://localhost/x", { method: "POST", body: JSON.stringify({ action }) }),
      { params: Promise.resolve({ id }) },
    );
  const actions = ["one", "two", "three", "four"];
  const answers = await Promise.all(actions.map(add));
  expect(answers.map((res) => res.status)).toEqual([200, 200, 200, 200]);

  const saved = await prisma.report.findUniqueOrThrow({ where: { id } });
  const history = JSON.parse(saved.versionHistory!) as Array<{ action: string; version: number }>;
  expect(history.map((entry) => entry.action).sort()).toEqual([...actions].sort());
  expect(new Set(history.map((entry) => entry.version)).size).toBe(4);
});

describe("the day a report was finished", () => {
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000);
  const finished = (data: Record<string, unknown>) =>
    prisma.report.create({
      data: {
        title: "T", clientName: "C", propertyAddress: "1 Test St", hazardType: "WATER", insuranceType: "HOME",
        status: "COMPLETED", userId: h.userId, createdAt: ago(9), ...data,
      },
    });
  const put = (reportId: string, body: unknown) =>
    PUT(
      new NextRequest("http://localhost/x", { method: "PUT", body: JSON.stringify(body) }),
      { params: Promise.resolve({ id: reportId }) },
    );
  const save = async (reportId: string, body: unknown) => {
    const res = await put(reportId, body);
    expect(res.status).toBe(200);
    return prisma.report.findUniqueOrThrow({ where: { id: reportId } });
  };

  it.skipIf(!HAS_DB)("is kept by a later edit, in place of the day it was due", async () => {
    const job = await finished({ completionDate: ago(2), lastEditedAt: ago(6) });
    expect((await save(job.id, { detailedReport: "Rewritten" })).completionDate).toEqual(job.lastEditedAt);
  });

  it.skipIf(!HAS_DB)("is kept by a new entry in its history too", async () => {
    const job = await finished({ completionDate: ago(-4), lastEditedAt: ago(6) });
    const res = await POST(
      new NextRequest("http://localhost/x", { method: "POST", body: JSON.stringify({ action: "one" }) }),
      { params: Promise.resolve({ id: job.id }) },
    );
    expect(res.status).toBe(200);
    expect((await prisma.report.findUniqueOrThrow({ where: { id: job.id } })).completionDate).toEqual(job.lastEditedAt);
  });

  it.skipIf(!HAS_DB)("isn't a day still to come, but is one somebody gives", async () => {
    const job = await finished({ completionDate: ago(6), lastEditedAt: ago(6) });
    const refused = await put(job.id, { completionDate: ago(-5).toISOString(), detailedReport: "Not saved" });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error.fields).toHaveProperty("completionDate");
    expect(await prisma.report.findUniqueOrThrow({ where: { id: job.id } })).toEqual(job);
    const given = ago(3);
    const saved = await save(job.id, { completionDate: given.toISOString() });
    expect(saved.completionDate).toEqual(given);
    // Giving it is an edit, so it isn't taken for a due date later.
    expect(saved.lastEditedAt!.getTime()).toBeGreaterThan(given.getTime());
  });

  it.skipIf(!HAS_DB)("can be today where the business is, though that day hasn't begun in UTC", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-27T20:00:00Z") });
    try {
      const job = await finished({ completionDate: ago(6), lastEditedAt: ago(6) });
      expect((await save(job.id, { completionDate: "2026-12-28" })).completionDate).toEqual(new Date());
      expect((await put(job.id, { completionDate: "2026-12-29" })).status).toBe(400);
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(!HAS_DB)("isn't settled by a save that is refused", async () => {
    const job = await finished({ completionDate: ago(2), lastEditedAt: ago(6) });
    await expect(
      saveEdit(h.userId, job.id, async () => {
        throw new Error("refused");
      }),
    ).rejects.toThrow("refused");
    expect(await prisma.report.findUniqueOrThrow({ where: { id: job.id } })).toEqual(job);
  });

  it.skipIf(!HAS_DB)("can't be changed by someone who has left the business since the request began", async () => {
    const owner = await prisma.user.create({ data: { email: `history-owner-${Date.now()}@test.local`, role: "ADMIN" } });
    const org = await prisma.organization.create({ data: { name: "History", ownerId: owner.id } });
    const maker = await prisma.user.create({
      data: { email: `history-maker-${Date.now()}@test.local`, role: "USER", organizationId: org.id },
    });
    const job = await finished({ userId: maker.id, completionDate: ago(6), lastEditedAt: ago(6) });
    await prisma.userInvite.create({
      data: {
        token: `history-${Date.now()}`, email: maker.email!, role: "USER", organizationId: org.id, createdById: owner.id,
        expiresAt: ago(-1), createdAt: ago(21), usedAt: ago(20), acceptedUserId: maker.id, acceptanceProvider: "password",
      } as never,
    });
    try {
      const write = (edit: object, where: { id: string }, tx: { report: typeof prisma.report }) =>
        tx.report.update({ where, data: { ...edit, detailedReport: "Written" } });
      expect((await saveEdit(maker.id, job.id, write as never) as typeof job).detailedReport).toBe("Written");
      await prisma.user.update({
        where: { id: maker.id },
        data: { organizationId: null, organizationLeftId: org.id, organizationLeftAt: new Date() },
      });
      await expect(saveEdit(maker.id, job.id, write as never)).rejects.toMatchObject({ code: "P2025" });
    } finally {
      await prisma.report.deleteMany({ where: { userId: maker.id } });
      await prisma.userInvite.deleteMany({ where: { organizationId: org.id } });
      await prisma.user.updateMany({ where: { id: maker.id }, data: { organizationId: null } });
      await prisma.organization.delete({ where: { id: org.id } });
      await prisma.user.deleteMany({ where: { id: { in: [owner.id, maker.id] } } });
    }
  });
});
