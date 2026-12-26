/**
 * RA-9294: someone removed from a business before leave dates were recorded
 * (04/10/2026) could still download its job addresses here. Only an accepted
 * invite shows they were ever there. The real rule runs (`resolveExportScope`,
 * `hasAcceptedInviteOutside`, `ownRecords`); only the database is a double.
 * Synthetic data only.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type Row = Record<string, unknown>;

const db = vi.hoisted(() => ({
  user: null as Record<string, unknown> | null,
  invites: [] as Record<string, unknown>[],
  failOn: null as "user" | "invite" | null,
  jobReads: 0,
}));

vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: { id: "u1" } }) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", () => {
  // Runs the filter the code really builds; a test it does not know throws.
  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([key, want]) => {
      if (key === "OR") return (want as Row[]).some((w) => matches(row, w));
      if (key === "NOT") return !matches(row, want as Row);
      if (want === null || typeof want !== "object") return row[key] === want;
      return Object.entries(want as Row).every(([test, value]) => {
        if (test === "not") return row[key] !== value;
        if (test === "gte") return row[key] !== null && (row[key] as Date) >= (value as Date);
        if (test === "lt") return row[key] !== null && (row[key] as Date) < (value as Date);
        throw new Error(`unknown filter ${test}`);
      });
    });
  return {
    prisma: {
      user: {
        findUnique: async () => {
          if (db.failOn === "user") throw new Error("database unavailable");
          return db.user;
        },
      },
      userInvite: {
        findFirst: async ({ where }: { where: Row }) => {
          if (db.failOn === "invite") throw new Error("database unavailable");
          return db.invites.find((i) => matches(i, where)) ?? null;
        },
      },
      inspection: {
        findMany: async ({ where }: { where: Row }) => {
          db.jobReads += 1;
          const job = {
            id: "job-1",
            userId: "u1",
            inspectionNumber: "SYN-0001",
            propertyAddress: "1 Synthetic Street",
            propertyPostcode: "4000",
            status: "SUBMITTED",
            technicianName: "Synthetic Person",
            createdAt: new Date("2026-05-01T00:00:00Z"),
            _count: { moistureReadings: 0, photos: 0 },
          };
          return matches(job, where) ? [job] : [];
        },
      },
    },
  };
});

import { GET } from "../route";

const account = (over: Row = {}) => {
  db.user = {
    id: "u1",
    email: "u1@test.local",
    createdAt: new Date("2026-02-01T00:00:00Z"),
    organizationId: null,
    organizationLeftAt: null,
    organizationLeftId: null,
    ...over,
  };
};
const accepted = (organizationId: string, over: Row = {}) =>
  db.invites.push({
    organizationId,
    usedAt: new Date("2026-03-01T00:00:00Z"),
    acceptedUserId: "u1",
    email: "u1@test.local",
    ...over,
  });

async function download() {
  const res = await GET(new NextRequest("http://localhost/api/inspections/export"));
  return { status: res.status, type: res.headers.get("Content-Type"), text: await res.text() };
}

async function expectRefused(status: number, why: string) {
  const res = await download();
  expect(res.text).not.toContain("1 Synthetic Street");
  expect(res.status).toBe(status);
  expect(JSON.parse(res.text).error.message).toContain(why);
  expect(db.jobReads).toBe(0);
}

async function expectJobs() {
  const res = await download();
  expect(res.status).toBe(200);
  expect(res.type).toBe("text/csv");
  expect(res.text).toContain("1 Synthetic Street");
}

beforeEach(() => {
  db.invites.length = 0;
  db.failOn = null;
  db.jobReads = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
  account();
});

const ASK_OWNER = "Ask the owner of that business";
const LEFT_AT = new Date("2026-08-01T00:00:00Z");

describe("a person with a trace of another business gets no jobs", () => {
  it("removed before leaving was recorded: only an accepted invite shows it", async () => {
    accepted("business-a");
    await expectRefused(403, ASK_OWNER);
  });

  it("the same, with an invite from before acceptance was tied to an account", async () => {
    accepted("business-a", { acceptedUserId: null });
    await expectRefused(403, ASK_OWNER);
  });

  it("the same, and now in business B", async () => {
    account({ organizationId: "business-b" });
    accepted("business-a");
    await expectRefused(403, ASK_OWNER);
  });

  it.each([
    ["date", { organizationLeftAt: LEFT_AT }],
    ["business", { organizationLeftId: "business-a" }],
  ])("half a leave record (%s only)", async (_half, over) => {
    account(over);
    await expectRefused(403, ASK_OWNER);
  });

  it("a full leave record", async () => {
    account({ organizationLeftAt: LEFT_AT, organizationLeftId: "business-a" });
    accepted("business-a");
    await expectRefused(403, ASK_OWNER);
  });
});

describe("membership that cannot be read gives no jobs, and says to try again", () => {
  it.each(["user", "invite"] as const)("the %s lookup fails", async (failOn) => {
    db.failOn = failOn;
    await expectRefused(503, "Try again");
  });
});

describe("a person with no trace of another business still gets their jobs", () => {
  it("a sole owner", async () => {
    account({ organizationId: "business-b" });
    await expectJobs();
  });

  it("an account with no business", async () => {
    await expectJobs();
  });

  it("a member whose only accepted invite is to the business they are in now", async () => {
    account({ organizationId: "business-b" });
    accepted("business-b");
    await expectJobs();
  });

  it("an owner who was invited elsewhere and never accepted", async () => {
    account({ organizationId: "business-b" });
    accepted("business-a", { usedAt: null, acceptedUserId: null });
    await expectJobs();
  });
});
