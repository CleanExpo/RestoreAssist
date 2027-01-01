/** Two entries saved at the same moment, against a real database. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";

const h = vi.hoisted(() => ({ userId: "" }));
vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: { id: h.userId } }) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

import { POST } from "../route";
import { PUT } from "../../route";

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
  const save = async (reportId: string, body: unknown) => {
    const res = await PUT(
      new NextRequest("http://localhost/x", { method: "PUT", body: JSON.stringify(body) }),
      { params: Promise.resolve({ id: reportId }) },
    );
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
    expect((await save(job.id, { completionDate: ago(-5).toISOString() })).completionDate).toEqual(job.completionDate);
    const given = ago(3);
    const saved = await save(job.id, { completionDate: given.toISOString() });
    expect(saved.completionDate).toEqual(given);
    // Giving it is an edit, so it isn't taken for a due date later.
    expect(saved.lastEditedAt!.getTime()).toBeGreaterThan(given.getTime());
  });
});
