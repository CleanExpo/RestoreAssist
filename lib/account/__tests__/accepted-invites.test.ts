/**
 * RA-9291: older accepted invites are found by email address alone. The match
 * must be exact, because Prisma's case-insensitive one is an SQL pattern in
 * which `_` and `%` match other people's addresses.
 */
import { expect, it, vi } from "vitest";
import { isInstantUnreceiptedInvite } from "@/lib/billing/invite-membership";

const findFirst = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null));
vi.mock("@/lib/prisma", () => ({ prisma: { userInvite: { findFirst } } }));

import { hasAcceptedInviteOutside, linkAcceptedInvites } from "../accepted-invites";

const createdAt = new Date("2026-02-01T00:00:00Z");
const dayBefore = new Date("2026-01-31T00:00:00Z");

it("compares the address exactly, never as a pattern", async () => {
  await hasAcceptedInviteOutside({ id: "u1", email: " Jo_S@Test.local", createdAt, organizationId: "b" });
  expect(findFirst).toHaveBeenCalledWith({
    where: {
      organizationId: { not: "b" },
      OR: [
        { acceptedUserId: "u1", usedAt: { not: null } },
        { acceptedUserId: null, email: "jo_s@test.local", usedAt: { not: null, gte: dayBefore } },
      ],
    },
    select: { id: true },
  });
});

it("links each account's own older invites, and only those with no account yet", async () => {
  const updateMany = vi.fn();
  const findMany = vi.fn(async () => [{ id: "u1", email: "U1@test.local", createdAt }]);
  await linkAcceptedInvites({ user: { findMany }, userInvite: { updateMany } } as never, { id: "u1" });
  expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "u1" } }));
  expect(updateMany).toHaveBeenCalledTimes(1);
  expect(updateMany).toHaveBeenCalledWith({
    where: { acceptedUserId: null, email: "u1@test.local", usedAt: { not: null, gte: dayBefore } },
    data: { acceptedUserId: "u1" },
  });
});

it("linking an account does not turn an old role change into a join", () => {
  const row = { usedAt: createdAt, createdAt, acceptanceProvider: null };
  expect(isInstantUnreceiptedInvite({ ...row, acceptedUserId: null })).toBe(true);
  expect(isInstantUnreceiptedInvite({ ...row, acceptedUserId: "u1" })).toBe(true);
  expect(isInstantUnreceiptedInvite({ ...row, acceptedUserId: "u1", acceptanceProvider: "google" })).toBe(false);
});
