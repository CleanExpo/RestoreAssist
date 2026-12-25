/**
 * The download holds the caller's own records, by the shared rule in
 * lib/auth/own-records (tested there): every list is filtered by it.
 */
import { expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const JOINED = new Date("2026-09-10T00:00:00Z");
const LEFT = new Date("2026-09-20T00:00:00Z");
const own = { userId: "user-1", NOT: { createdAt: { gte: JOINED, lt: LEFT } } };
const filters = vi.hoisted(() => [] as unknown[]);

vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: { id: "user-1" } }) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: async () => null }));
vi.mock("@/lib/auth/own-records", () => ({ ownRecords: async () => own }));
vi.mock("@/lib/prisma", () => {
  const findMany = async (args: { where: unknown }) => {
    filters.push(args.where);
    return [];
  };
  return {
    prisma: {
      user: { findUnique: async () => ({ id: "user-1" }) },
      report: { findMany },
      client: { findMany },
      inspection: { findMany },
      estimate: { findMany },
    },
  };
});

import { GET } from "../route";

it("filters reports, clients, jobs and estimates by the caller's own records", async () => {
  const res = await GET(new NextRequest("http://localhost/api/user/export"));
  expect(res.status).toBe(200);
  expect(filters).toEqual([own, own, own, own]);
});
