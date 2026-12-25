/**
 * RA-9291: someone who left a business could still download its jobs and
 * clients, because the export selected by creator alone. Job records now come
 * out only for a person with no trace of another business. Synthetic data only.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type Row = Record<string, unknown>;
interface Invite {
  organizationId: string;
  usedAt: Date | null;
  acceptedUserId: string | null;
  email: string;
}

const db = vi.hoisted(() => ({
  user: null as Record<string, unknown> | null,
  invites: [] as unknown[],
  failOn: null as "user" | "invite" | null,
  recordReads: 0,
}));

vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: { id: "u1" } }) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: async () => null }));
vi.mock("@/lib/auth/redact-money", () => ({ moneySafe: async (_s: unknown, data: unknown) => data }));
vi.mock("@/lib/prisma", () => {
  // Runs the filter the code really builds; an operator it does not know throws.
  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([key, want]) => {
      if (key === "OR") return (want as Row[]).some((w) => matches(row, w));
      if (want === null || typeof want !== "object") return row[key] === want;
      return Object.entries(want as Row).every(([op, value]) => {
        if (op === "mode") return true;
        if (op === "equals") return String(row[key]).toLowerCase() === String(value).toLowerCase();
        if (op === "not") return row[key] !== value;
        throw new Error(`unknown operator ${op}`);
      });
    });
  const list = (id: string) => async () => {
    db.recordReads += 1;
    return [{ id, userId: "u1" }];
  };
  return {
    prisma: {
      user: {
        findUnique: async ({ select }: { select: Row }) => {
          if (db.failOn === "user" && "organizationLeftAt" in select) throw new Error("database unavailable");
          return db.user;
        },
      },
      userInvite: {
        findFirst: async ({ where }: { where: Row }) => {
          if (db.failOn === "invite") throw new Error("database unavailable");
          return (db.invites as Row[]).find((i) => matches(i, where)) ?? null;
        },
      },
      report: { findMany: list("report-1") },
      client: { findMany: list("client-1") },
      inspection: { findMany: list("job-1") },
      estimate: { findMany: list("estimate-1") },
    },
  };
});

import { GET } from "../route";

const account = (over: Row = {}) => {
  db.user = {
    id: "u1",
    name: "Synthetic Person",
    email: "U1@test.local",
    organizationId: null,
    organizationLeftAt: null,
    organizationLeftId: null,
    ...over,
  };
};
const accepted = (organizationId: string, over: Partial<Invite> = {}) =>
  db.invites.push({
    organizationId,
    usedAt: new Date("2026-03-01T00:00:00Z"),
    acceptedUserId: "u1",
    email: "u1@test.local",
    ...over,
  });
const LEFT_A = { organizationLeftAt: new Date("2026-08-01T00:00:00Z"), organizationLeftId: "business-a" };

async function download() {
  const res = await GET(new NextRequest("http://localhost/api/user/export"));
  expect(res.status).toBe(200);
  const text = await res.text();
  return { text, body: JSON.parse(text), filename: res.headers.get("Content-Disposition") };
}

async function expectProfileOnly() {
  const { text, body, filename } = await download();
  for (const id of ["report-1", "client-1", "job-1", "estimate-1"]) expect(text).not.toContain(id);
  expect(db.recordReads).toBe(0);
  expect(body.scope).toBe("profile");
  expect(body.user.name).toBe("Synthetic Person");
  expect(filename).toContain("restoreassist-profile-");
  return body;
}

async function expectEverything() {
  const { body, filename } = await download();
  expect(body.reports[0].id).toBe("report-1");
  expect(body.clients[0].id).toBe("client-1");
  expect(body.inspections[0].id).toBe("job-1");
  expect(body.estimates[0].id).toBe("estimate-1");
  expect(body.note).toBeUndefined();
  expect(filename).toContain("restoreassist-export-");
}

beforeEach(() => {
  db.invites.length = 0;
  db.failOn = null;
  db.recordReads = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
  account();
});

describe("a person with a trace of another business gets their profile only", () => {
  it("left business A", async () => {
    account(LEFT_A);
    accepted("business-a");
    expect((await expectProfileOnly()).note).toContain("Ask the owner of that business");
  });

  it("left business A and now owns business B", async () => {
    account({ ...LEFT_A, organizationId: "business-b" });
    accepted("business-a");
    await expectProfileOnly();
  });

  it("left business A, whose invite no longer exists", async () => {
    account(LEFT_A);
    await expectProfileOnly();
  });

  it("left business A before leaving was recorded", async () => {
    accepted("business-a");
    await expectProfileOnly();
  });

  it("owns business B, and only an old accepted invite shows they were at A", async () => {
    account({ organizationId: "business-b" });
    accepted("business-a");
    await expectProfileOnly();
  });

  it("an invite from before acceptance was tied to an account is matched by email", async () => {
    accepted("business-a", { acceptedUserId: null });
    await expectProfileOnly();
  });

  it.each([
    ["date", { organizationLeftAt: LEFT_A.organizationLeftAt }],
    ["business", { organizationLeftId: "business-a" }],
  ])("half a leave record (%s only)", async (_half, over) => {
    account(over);
    await expectProfileOnly();
  });

  it("left business A and came back to it", async () => {
    account({ ...LEFT_A, organizationId: "business-a" });
    accepted("business-a");
    await expectProfileOnly();
  });
});

describe("membership that cannot be read gives the profile only, and says why", () => {
  it.each(["user", "invite"] as const)("the %s lookup fails", async (failOn) => {
    db.failOn = failOn;
    expect((await expectProfileOnly()).note).toContain("could not confirm");
  });
});

describe("a person with no trace of another business still gets everything", () => {
  it("a sole owner", async () => {
    account({ organizationId: "business-b" });
    await expectEverything();
  });

  it("an account with no business", async () => {
    await expectEverything();
  });

  it("someone whose only accepted invite is to the business they are in now", async () => {
    account({ organizationId: "business-b" });
    accepted("business-b");
    await expectEverything();
  });

  it("an owner who was invited elsewhere and never accepted", async () => {
    account({ organizationId: "business-b" });
    accepted("business-a", { usedAt: null, acceptedUserId: null });
    await expectEverything();
  });

  it("an owner is not affected by another person's invite", async () => {
    account({ organizationId: "business-b" });
    accepted("business-a", { acceptedUserId: "someone-else", email: "else@test.local" });
    await expectEverything();
  });
});
