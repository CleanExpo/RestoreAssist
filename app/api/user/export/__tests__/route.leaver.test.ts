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
vi.mock("@/lib/auth/get-api-session", () => ({ getApiSession: async () => ({ user: { id: "u1" } }) }));
vi.mock("@/lib/csrf", () => ({ validateCsrf: () => null }));
vi.mock("@/lib/stripe", () => ({ stripe: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: async () => null }));
vi.mock("@/lib/auth/redact-money", () => ({ moneySafe: async (_s: unknown, data: unknown) => data }));
vi.mock("@/lib/prisma", () => {
  // Runs the filter the code really builds; a test it does not know throws.
  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([key, want]) => {
      if (key === "OR") return (want as Row[]).some((w) => matches(row, w));
      if (want === null || typeof want !== "object") return row[key] === want;
      return Object.entries(want as Row).every(([test, value]) => {
        if (test === "not") return row[key] !== value;
        if (test === "gte") return row[key] !== null && (row[key] as Date) >= (value as Date);
        throw new Error(`unknown filter ${test}`);
      });
    });
  const pick = (row: Row, select: Row) => Object.fromEntries(Object.keys(select).map((key) => [key, row[key]]));
  const list = (id: string) => async ({ where }: { where: Row }) => {
    db.recordReads += 1;
    return matches({ userId: "u1" }, where) ? [{ id, userId: "u1" }] : [];
  };
  const prisma = {
    user: {
      findUnique: async ({ where, select }: { where: Row; select: Row }) => {
        if (db.failOn === "user" && "organizationLeftAt" in select) throw new Error("database unavailable");
        return db.user && matches(db.user, where) ? pick(db.user, select) : null;
      },
      findFirst: async () => null,
      findMany: async ({ where, select }: { where: Row; select: Row }) =>
        db.user && matches(db.user, where) ? [pick(db.user, select)] : [],
      update: async ({ data }: { data: Row }) => Object.assign(db.user!, data),
    },
    userInvite: {
      findFirst: async ({ where }: { where: Row }) => {
        if (db.failOn === "invite") throw new Error("database unavailable");
        return (db.invites as Row[]).find((i) => matches(i, where)) ?? null;
      },
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        for (const i of (db.invites as Row[]).filter((row) => matches(row, where))) Object.assign(i, data);
      },
    },
    report: { findMany: list("report-1") },
    client: { findMany: list("client-1") },
    inspection: { findMany: list("job-1") },
    estimate: { findMany: list("estimate-1") },
    $transaction: async (run: (tx: unknown) => unknown): Promise<unknown> => run(prisma),
  };
  return { prisma };
});

import { PUT } from "@/app/api/user/profile/route";
import { GET } from "../route";

const account = (over: Row = {}) => {
  db.user = {
    id: "u1",
    name: "Synthetic Person",
    email: "U1@test.local",
    phone: "not-for-download",
    createdAt: new Date("2026-02-01T00:00:00Z"),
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
const BELONGED = "you have belonged to another business. Ask the owner of that business";

async function download() {
  const res = await GET(new NextRequest("http://localhost/api/user/export"));
  expect(res.status).toBe(200);
  const text = await res.text();
  return { text, body: JSON.parse(text), filename: res.headers.get("Content-Disposition") };
}

async function expectProfileOnly(why = BELONGED) {
  const { text, body, filename } = await download();
  for (const id of ["report-1", "client-1", "job-1", "estimate-1", "not-for-download"]) {
    expect(text).not.toContain(id);
  }
  expect(db.recordReads).toBe(0);
  expect(body.scope).toBe("profile");
  expect(body.note).toContain(why);
  expect(body.user.name).toBe("Synthetic Person");
  expect(filename).toContain("restoreassist-profile-");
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
    await expectProfileOnly();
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

  it("joined business A and got their account in the same moment", async () => {
    account({ createdAt: new Date("2026-03-01T00:00:02Z") });
    accepted("business-a", { acceptedUserId: null });
    await expectProfileOnly();
  });

  it("changed their email address, with only an old invite to show they were at A", async () => {
    accepted("business-a", { acceptedUserId: null });
    const res = await PUT(
      new NextRequest("http://localhost/api/user/profile", {
        method: "PUT",
        body: JSON.stringify({ email: "new-address@test.local" }),
      }),
    );
    expect(res.status).toBe(200);
    expect(db.user!.email).toBe("new-address@test.local");
    await expectProfileOnly();
  });

  it.each([
    ["date", { organizationLeftAt: LEFT_A.organizationLeftAt }],
    ["business", { organizationLeftId: "business-a" }],
    ["blank business", { organizationLeftId: "" }],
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
    await expectProfileOnly("could not confirm");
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

  it.each([
    ["at another address", { acceptedUserId: "someone-else", email: "else@test.local" }],
    ["at the same address", { acceptedUserId: "someone-else" }],
  ])("an owner is not affected by an invite another account accepted %s", async (_where, over) => {
    account({ organizationId: "business-b" });
    accepted("business-a", over);
    await expectEverything();
  });

  it("an owner is not affected by an invite used at their address before their account existed", async () => {
    account({ organizationId: "business-b", createdAt: new Date("2026-06-01T00:00:00Z") });
    accepted("business-a", { acceptedUserId: null });
    await expectEverything();
  });
});

it("says there is no account when the row behind the session is gone", async () => {
  db.user = null;
  const res = await GET(new NextRequest("http://localhost/api/user/export"));
  expect(res.status).toBe(404);
  expect(db.recordReads).toBe(0);
});
