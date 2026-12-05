/**
 * RA-8798 — the V1 reference seed now saves and signs a SWMS inside its one
 * transaction, about a dozen queries. Prisma's default 5 s limit is too short
 * for that on a remote test database, so the route must set its own.
 */
import { describe, it, expect, vi } from "vitest";
import { NextRequest } from "next/server";

const transaction = vi.hoisted(() => vi.fn().mockResolvedValue({}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: vi.fn().mockResolvedValue({ organizationId: null }) },
    $transaction: transaction,
  },
}));
vi.mock("next-auth", () => ({
  getServerSession: vi.fn().mockResolvedValue({ user: { id: "u1" } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("../_helpers", () => ({ testHelpersBlocked: () => null }));
vi.mock("@/lib/v1/reference-claim-fixture", () => ({
  seedReferenceClaim: vi.fn(),
  V1_REFERENCE_CAPABILITY_CHECKS: [],
}));

import { POST } from "../seed-v1-reference-claim/route";
import { PG_POOL_CONNECTION_TIMEOUT_MS } from "@/lib/prisma-pool-config";

describe("seed-v1-reference-claim transaction limits (RA-8798)", () => {
  it("allows the whole seed more than Prisma's default 5 seconds", async () => {
    const res = await POST(
      new NextRequest("http://localhost/api/test/seed-v1-reference-claim", {
        method: "POST",
        body: "{}",
      }),
    );
    expect(res.status).toBe(200);
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), {
      maxWait: PG_POOL_CONNECTION_TIMEOUT_MS,
      timeout: 30_000,
    });
  });
});
