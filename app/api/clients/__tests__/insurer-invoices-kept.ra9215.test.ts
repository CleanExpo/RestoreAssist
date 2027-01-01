/**
 * RA-9215: an insurer's tax invoice is a financial record the business must
 * keep. Neither client delete route may remove a client that has one. The
 * database side is in lib/invoices/__tests__/insurer-issued-kept.ra9215.pglite.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn(async () => ({ user: { id: "u1" } })) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn(async () => null) }));
const db = vi.hoisted(() => ({
  clientFindFirst: vi.fn(),
  clientFindMany: vi.fn(),
  clientDelete: vi.fn(),
  clientDeleteMany: vi.fn(),
  reportCount: vi.fn(),
  rctiFindFirst: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    client: {
      findFirst: db.clientFindFirst,
      findMany: db.clientFindMany,
      delete: db.clientDelete,
      deleteMany: db.clientDeleteMany,
    },
    report: { count: db.reportCount },
    insurerIssuedInvoice: { findFirst: db.rctiFindFirst },
  },
}));

import { DELETE as deleteOne } from "../[id]/route";
import { DELETE as deleteMany } from "../bulk-delete/route";

const one = () =>
  deleteOne(new NextRequest("http://localhost/api/clients/c1", { method: "DELETE" }), {
    params: Promise.resolve({ id: "c1" }),
  });
const bulk = () =>
  deleteMany(
    new NextRequest("http://localhost/api/clients/bulk-delete", {
      method: "DELETE",
      body: JSON.stringify({ ids: ["c1", "c2"] }),
    }),
  );

beforeEach(() => {
  vi.clearAllMocks();
  db.clientFindFirst.mockResolvedValue({ id: "c1" });
  db.clientFindMany.mockResolvedValue([{ id: "c1" }, { id: "c2" }]);
  db.reportCount.mockResolvedValue(0);
  db.rctiFindFirst.mockResolvedValue({ id: "r1" });
});

describe("a client with insurer-issued invoices", () => {
  it("cannot be deleted on its own", async () => {
    const res = await one();
    expect(res.status).toBe(409);
    expect((await res.json()).error.message).toMatch(/insurer/i);
    expect(db.clientDelete).not.toHaveBeenCalled();
  });

  it("cannot be deleted in bulk", async () => {
    const res = await bulk();
    expect(res.status).toBe(409);
    expect(db.clientDeleteMany).not.toHaveBeenCalled();
    expect(db.rctiFindFirst.mock.calls[0][0].where).toEqual({ userId: "u1", clientId: { in: ["c1", "c2"] } });
  });

  it("a client with none is still deleted by both routes", async () => {
    db.rctiFindFirst.mockResolvedValue(null);
    expect((await one()).status).toBe(200);
    expect((await bulk()).status).toBe(200);
    expect(db.clientDelete).toHaveBeenCalledTimes(1);
    expect(db.clientDeleteMany).toHaveBeenCalledTimes(1);
  });
});
