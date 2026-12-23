/**
 * RA-7933 — a removed team member is still the creator of what they made for
 * the business. `ownRecords` must leave that work out, and only that work.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ user: vi.fn(), start: vi.fn() }));

vi.mock("@/lib/prisma", () => ({ prisma: { user: { findUnique: db.user } } }));
vi.mock("@/lib/organization-credits", () => ({
  getMembershipStart: db.start,
}));

import { ownRecords, ownsRecord } from "../own-records";

const JOINED = new Date("2026-09-10T00:00:00Z");
const LEFT = new Date("2026-09-20T00:00:00Z");
const on = (iso: string) => ({ userId: "u1", createdAt: new Date(iso) });

beforeEach(() => {
  db.user.mockReset().mockResolvedValue({
    email: "u1@test.local",
    organizationLeftAt: LEFT,
    organizationLeftId: "org",
  });
  db.start.mockReset().mockResolvedValue(JOINED);
});

describe("ownRecords", () => {
  it("is exactly { userId } for someone who never left a business", async () => {
    db.user.mockResolvedValue({
      email: "u1@test.local",
      organizationLeftAt: null,
      organizationLeftId: null,
    });
    expect(await ownRecords("u1")).toEqual({ userId: "u1" });
  });

  it("leaves out what a removed member made while they belonged", async () => {
    expect(await ownRecords("u1")).toEqual({
      userId: "u1",
      NOT: { createdAt: { gte: JOINED, lt: LEFT } },
    });
  });

  it("leaves out everything before the leave when the join date is unproven", async () => {
    db.start.mockResolvedValue(null);
    expect(await ownRecords("u1")).toEqual({
      userId: "u1",
      NOT: { createdAt: { gte: new Date(0), lt: LEFT } },
    });
  });
});

describe("inside a transaction", () => {
  it("asks only the transaction's own connection", async () => {
    const tx = { user: { findUnique: vi.fn(db.user) } };
    db.user.mockClear();
    await ownRecords("u1", tx as never);
    await ownsRecord("u1", on("2026-09-15T00:00:00Z"), tx as never);
    expect(tx.user.findUnique).toHaveBeenCalledTimes(2);
    expect(db.start.mock.calls.every((c) => c[3] === tx)).toBe(true);
  });
});

describe("ownsRecord", () => {
  it("refuses the business's work and keeps the member's own", async () => {
    expect(await ownsRecord("u1", on("2026-09-15T00:00:00Z"))).toBe(false);
    expect(await ownsRecord("u1", on("2026-09-05T00:00:00Z"))).toBe(true);
    expect(await ownsRecord("u1", on("2026-09-25T00:00:00Z"))).toBe(true);
  });

  it("refuses someone else's record", async () => {
    expect(await ownsRecord("u2", on("2026-09-05T00:00:00Z"))).toBe(false);
  });
});
