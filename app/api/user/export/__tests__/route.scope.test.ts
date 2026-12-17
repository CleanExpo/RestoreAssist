/**
 * Gap sweep 17/12/2026, item 6: the personal data export selected by `userId`
 * only, so a technician (or a removed member, who keeps their login) could take
 * the business's client list, jobs and estimates. Business records go only to
 * the business's owner or an ADMIN; a removed member keeps what they made
 * outside their membership window, the same window the tenancy layer uses.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const session = vi.hoisted(() => ({ id: "u1" }));
const userRow = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
const membershipStart = vi.hoisted(() => ({ value: null as Date | null }));
const calls = vi.hoisted(() => [] as Array<[string, Record<string, unknown>]>);

vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: { id: session.id } }) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: async () => null }));
vi.mock("@/lib/auth/redact-money", () => ({ moneySafe: async (_s: unknown, data: unknown) => data }));
vi.mock("@/lib/organization-credits", () => ({
  getMembershipStart: async () => membershipStart.value,
}));
vi.mock("@/lib/prisma", () => {
  const record = (model: string) => async (args: Record<string, unknown>) => {
    calls.push([model, args]);
    return model === "User" ? { id: session.id, ...userRow.value } : [];
  };
  return {
    prisma: {
      user: { findUnique: record("User") },
      report: { findMany: record("Report") },
      client: { findMany: record("Client") },
      inspection: { findMany: record("Inspection") },
      estimate: { findMany: record("Estimate") },
    },
  };
});

import { GET } from "../route";

const BUSINESS_MODELS = ["Client", "Estimate", "Inspection", "Report"];
const businessQueries = () => calls.filter(([m]) => BUSINESS_MODELS.includes(m));

async function run() {
  const res = await GET(new NextRequest("http://localhost/api/user/export"));
  return { res, body: JSON.parse(await res.text()) };
}

beforeEach(() => {
  calls.length = 0;
  membershipStart.value = null;
});

describe("data export: business records go only to the business's owner or an ADMIN", () => {
  it("a technician inside a business gets their profile and no business records", async () => {
    userRow.value = {
      role: "USER", email: "t@x.com", organizationId: "org1",
      organization: { ownerId: "owner1" }, organizationLeftAt: null, organizationLeftId: null,
    };
    const { res, body } = await run();
    expect(res.status).toBe(200);
    expect(businessQueries()).toEqual([]);
    expect(body.clients).toEqual([]);
    expect(body.reports).toEqual([]);
    expect(body.estimates).toEqual([]);
    expect(body.inspections).toEqual([]);
    expect(body.scope).toBe("personal");
  });

  it("a manager inside a business is limited the same way", async () => {
    userRow.value = {
      role: "MANAGER", email: "m@x.com", organizationId: "org1",
      organization: { ownerId: "owner1" }, organizationLeftAt: null, organizationLeftId: null,
    };
    await run();
    expect(businessQueries()).toEqual([]);
  });

  it("a removed member cannot export what they made inside the business", async () => {
    const joined = new Date("2026-01-01T00:00:00Z");
    const left = new Date("2026-12-01T00:00:00Z");
    membershipStart.value = joined;
    userRow.value = {
      role: "USER", email: "t@x.com", organizationId: null, organization: null,
      organizationLeftAt: left, organizationLeftId: "org1",
    };
    await run();
    expect(businessQueries().length).toBe(4);
    for (const [, args] of businessQueries()) {
      expect(args.where).toEqual({
        userId: "u1",
        NOT: { createdAt: { gte: joined, lt: left } },
      });
    }
  });

  it("a removed member with no provable join date loses everything before they left", async () => {
    const left = new Date("2026-12-01T00:00:00Z");
    userRow.value = {
      role: "USER", email: "t@x.com", organizationId: null, organization: null,
      organizationLeftAt: left, organizationLeftId: "org1",
    };
    await run();
    for (const [, args] of businessQueries()) {
      expect(args.where).toEqual({
        userId: "u1",
        NOT: { createdAt: { gte: new Date(0), lt: left } },
      });
    }
  });

  it("the business owner and an ADMIN keep the full export of their own records", async () => {
    for (const row of [
      { role: "USER", organizationId: "org1", organization: { ownerId: "u1" } },
      { role: "ADMIN", organizationId: "org1", organization: { ownerId: "owner1" } },
    ]) {
      calls.length = 0;
      userRow.value = { email: "a@x.com", organizationLeftAt: null, organizationLeftId: null, ...row };
      const { body } = await run();
      expect(body.scope).toBe("full");
      expect(businessQueries().map(([, a]) => a.where)).toEqual([
        { userId: "u1" }, { userId: "u1" }, { userId: "u1" }, { userId: "u1" },
      ]);
    }
  });

  it("a solo account (never in a business) keeps the full export", async () => {
    userRow.value = {
      role: "USER", email: "s@x.com", organizationId: null, organization: null,
      organizationLeftAt: null, organizationLeftId: null,
    };
    const { body } = await run();
    expect(body.scope).toBe("full");
    expect(businessQueries().length).toBe(4);
  });
});
