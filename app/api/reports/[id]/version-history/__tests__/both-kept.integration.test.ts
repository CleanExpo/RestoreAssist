/** Two entries saved at the same moment, against a real database. */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";

const h = vi.hoisted(() => ({ userId: "" }));
vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: { id: h.userId } }) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

import { POST } from "../route";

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
