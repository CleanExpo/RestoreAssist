/**
 * Rate-limit key regression guard.
 *
 * The bulk-delete cap (10 / 15min) must be keyed on session.user.id, not the
 * client IP — IP keys are bypassable in serverless cold starts (CLAUDE.md rule 8).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/auth/own-records", () =>
  import("@/lib/auth/__tests__/helpers/own-records-current-member"),
);
vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: vi.fn(async () => null),
}));
vi.mock("@/lib/prisma", () => {
  const prisma = {
    client: { findMany: vi.fn(), deleteMany: vi.fn() },
    report: { count: vi.fn(async () => 0) },
    $queryRaw: vi.fn(async () => []),
    $transaction: (cb: (tx: unknown) => unknown) => cb(prisma),
  };
  return { prisma };
});

import { DELETE } from "../route";
import { getServerSession } from "next-auth";
import { applyRateLimit } from "@/lib/rate-limiter";
import { prisma } from "@/lib/prisma";

function makeRequest(ids: string[]) {
  return new NextRequest("http://localhost/api/clients/bulk-delete", {
    method: "DELETE",
    body: JSON.stringify({ ids }),
  });
}

describe("DELETE /api/clients/bulk-delete rate-limit key", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getServerSession).mockResolvedValue({
      user: { id: "u1", email: "owner@example.com" },
    } as never);
    vi.mocked(prisma.client.findMany).mockResolvedValue([{ id: "c1" }] as never);
    vi.mocked(prisma.client.deleteMany).mockResolvedValue({ count: 1 } as never);
  });

  it("keys the rate limit on session.user.id", async () => {
    const res = await DELETE(makeRequest(["c1"]));
    expect(res.status).toBe(200);
    expect(applyRateLimit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ key: "u1" }),
    );
  });

  // RA-8455: the report would carry the client's answers to the next client.
  it("refuses a client who has reports, as deleting one does", async () => {
    vi.mocked(prisma.report.count).mockResolvedValueOnce(1 as never);
    const res = await DELETE(makeRequest(["c1"]));
    expect(res.status).toBe(409);
    expect(prisma.client.deleteMany).not.toHaveBeenCalled();
  });
});
