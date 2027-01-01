/**
 * RA-8011 Slice A: who can reach a lead.
 *
 * A lead has no owner column of its own; it is reached through its client. The
 * fake database evaluates the real `where` each helper returns against seeded
 * clients and leads, so dropping or widening a tenancy clause changes the ids
 * and fails a case.
 *
 * Seen failing first:
 *   - resolveLeadWriteReach built from the client READ reach: the MANAGER-write
 *     case reaches colleagues' leads ["l-a", "l-m", "l-t"] instead of ["l-m"].
 *   - resolveLeadReach built from "read" intent instead of "read-financial":
 *     the technician-read case reaches every lead in the business.
 */
import type { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", async () => ({
  prisma: (await import("./helpers/fake-tenant-db")).fakePrisma,
}));

import {
  isPlatformReach,
  resolveLeadReach,
  resolveLeadWriteReach,
} from "@/lib/auth/assert-tenancy";
import { USERS, matches, seed, sessionFor } from "./helpers/fake-tenant-db";

const CLIENTS = [
  { id: "c-a", userId: "admin-a", workspaceId: null },
  { id: "c-m", userId: "manager-a", workspaceId: null },
  { id: "c-t", userId: "tech-a", workspaceId: null },
  { id: "c-b", userId: "admin-b", workspaceId: null },
];
const LEADS = [
  { id: "l-a", clientId: "c-a", createdByUserId: "manager-a" },
  { id: "l-m", clientId: "c-m", createdByUserId: "manager-a" },
  { id: "l-t", clientId: "c-t", createdByUserId: "admin-a" },
  { id: "l-b", clientId: "c-b", createdByUserId: "admin-b" },
];

async function readable(userId: string) {
  const reach = await resolveLeadReach(sessionFor(userId));
  if (!reach.ok) throw new Error(reach.reason);
  const where = reach.data satisfies Prisma.LeadWhereInput;
  return LEADS.filter((l) => matches(l, where as object)).map((l) => l.id);
}

async function writable(userId: string) {
  const reach = await resolveLeadWriteReach(sessionFor(userId));
  if (!reach.ok) throw new Error(reach.reason);
  const where = reach.data satisfies Prisma.LeadWhereInput;
  return LEADS.filter((l) => matches(l, where as object)).map((l) => l.id);
}

beforeEach(() => {
  seed({ user: [...USERS], client: [...CLIENTS], lead: [...LEADS] });
});

describe("resolveLeadReach (RA-8011)", () => {
  it.each([
    ["admin-a", ["l-a", "l-m", "l-t"]],
    ["manager-a", ["l-a", "l-m", "l-t"]],
    ["tech-a", ["l-t"]],
    ["admin-b", ["l-b"]],
  ] as const)("%s reads %j", async (userId, expected) => {
    expect(await readable(userId)).toEqual(expected);
  });

  it("goes through the client, never a column on the lead", async () => {
    const reach = await resolveLeadReach(sessionFor("admin-a"));
    expect(reach.ok).toBe(true);
    if (!reach.ok) return;
    expect(Object.keys(reach.data)).toEqual(["client"]);
  });

  it("refuses no session", async () => {
    expect(await resolveLeadReach(null)).toMatchObject({ ok: false, status: 401 });
  });
});

describe("resolveLeadWriteReach (RA-8011)", () => {
  it.each([
    ["admin-a", ["l-a", "l-m", "l-t"]],
    ["manager-a", ["l-m"]],
    ["tech-a", ["l-t"]],
    ["admin-b", ["l-b"]],
  ] as const)("%s writes %j", async (userId, expected) => {
    expect(await writable(userId)).toEqual(expected);
  });

  it("does not let a manager write a lead they created on a colleague's client", async () => {
    // manager-a created l-a, but c-a belongs to admin-a.
    expect(await writable("manager-a")).not.toContain("l-a");
  });

  it("refuses no session", async () => {
    expect(await resolveLeadWriteReach(null)).toMatchObject({ ok: false, status: 401 });
  });
});

describe("staff reach no lead outside their own business (RA-9330)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("an allowlisted ADMIN reads and writes only their own business's leads", async () => {
    vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", "admin-a");
    expect(await readable("admin-a")).toEqual(["l-a", "l-m", "l-t"]);
    expect(await writable("admin-a")).toEqual(["l-a", "l-m", "l-t"]);
    expect(isPlatformReach(await resolveLeadReach(sessionFor("admin-a")))).toBe(false);
    expect(isPlatformReach(await resolveLeadWriteReach(sessionFor("admin-a")))).toBe(false);
  });

  it("the allowlist widens no other role", async () => {
    vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", "manager-a,tech-a");
    expect(await readable("tech-a")).toEqual(["l-t"]);
    expect(await writable("manager-a")).toEqual(["l-m"]);
  });

  // The operator log is written from this flag, so ordinary work must never set it.
  describe.each(["admin-a", "manager-a", "tech-a", "admin-b"])("%s is never logged as staff", (who) => {
    it.each([
      ["listed", who],
      ["not listed", "someone-else"],
      ["with an empty list", ""],
    ])("%s", async (_name, allowlist) => {
      vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", allowlist);
      const reaches = [
        await resolveLeadReach(sessionFor(who)),
        await resolveLeadWriteReach(sessionFor(who)),
      ];
      expect(reaches.map((r) => r.ok)).toEqual([true, true]);
      expect(reaches.map(isPlatformReach)).toEqual([false, false]);
    });
  });

  it("isPlatformReach is false for a refused reach", async () => {
    expect(isPlatformReach(await resolveLeadReach(null))).toBe(false);
  });
});
