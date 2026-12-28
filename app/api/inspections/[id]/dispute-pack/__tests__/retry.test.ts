/**
 * A retry with the same key, through the real idempotency wrapper over a small
 * ledger: the answer goes by where the job is now.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const db = vi.hoisted(() => ({ ledger: new Map<string, Record<string, unknown>>(), status: "DRAFT", missing: false }));

vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: { id: "owner-1" } }) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/own-records", () => import("@/lib/auth/__tests__/helpers/own-records-current-member"));
vi.mock("@/lib/auth/redact-money", () => ({ canSeeMoney: async () => true }));
vi.mock("@/lib/dispute-pack", () => ({ generateDisputePack: async () => new Uint8Array([37, 80, 68, 70]) }));
vi.mock("@/lib/prisma", () => {
  const same = (row: Record<string, unknown>, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) => typeof value === "object" || row[key] === value);
  const prisma = {
    inspection: {
      findUnique: async () =>
        db.missing ? null : { id: "insp-1", inspectionNumber: "NIR-1", status: db.status, userId: "owner-1", createdAt: new Date() },
    },
    idempotencyRecord: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const key = data.cacheKey as string;
        if (db.ledger.has(key)) throw Object.assign(new Error("taken"), { code: "P2002" });
        const row = { id: `row-${db.ledger.size}`, ...data };
        db.ledger.set(key, row);
        return row;
      },
      findUnique: async ({ where }: { where: { cacheKey: string } }) => db.ledger.get(where.cacheKey) ?? null,
      updateMany: async ({ where, data }: Record<"where" | "data", Record<string, unknown>>) => {
        const row = db.ledger.get(where.cacheKey as string);
        if (!row || !same(row, where)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
      deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
        const row = where.cacheKey && db.ledger.get(where.cacheKey as string);
        // The sweep of expired rows names no key; nothing here has expired.
        if (!row || !same(row, where)) return { count: 0 };
        db.ledger.delete(where.cacheKey as string);
        return { count: 1 };
      },
    },  };
  return { prisma };
});

import { POST } from "../route";

const ask = () =>
  POST(
    new NextRequest("http://localhost/api/inspections/insp-1/dispute-pack", {
      method: "POST",
      headers: { "Idempotency-Key": "one-key-for-every-try" },
    }),
    { params: Promise.resolve({ id: "insp-1" }) },
  );

beforeEach(() => {
  db.ledger.clear();
  Object.assign(db, { status: "DRAFT", missing: false });
});

it("makes the pack once a refused job has been submitted", async () => {
  expect((await ask()).status).toBe(400);
  db.status = "SUBMITTED";
  const made = await ask();
  expect(made.status).toBe(200);
  expect(made.headers.get("Idempotent-Replayed")).toBeNull();
  expect(made.headers.get("Content-Type")).toBe("application/pdf");
});

it("finds a job that wasn't there on the first try", async () => {
  Object.assign(db, { status: "SUBMITTED", missing: true });
  expect((await ask()).status).toBe(404);
  db.missing = false;
  expect((await ask()).status).toBe(200);
});
