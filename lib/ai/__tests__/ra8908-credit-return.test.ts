/**
 * RA-8908: a report credit taken for a platform-key call comes back exactly
 * once when nothing is delivered, including when the database fails part way.
 *
 * The database here is a small stand-in with real rollback, so a write that
 * fails inside a transaction leaves nothing behind, and a commit whose answer
 * is lost leaves everything behind.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type Row = {
  id: string;
  role: string;
  managedById: string | null;
  subscriptionStatus: string | null;
  trialEndsAt: Date | null;
  creditsRemaining: number;
  totalCreditsUsed: number;
};
type Change = { increment?: number; decrement?: number };
type Write = { where: Record<string, any>; data: Record<string, Change> };

const db = vi.hoisted(() => {
  const state = {
    rows: new Map<string, any>(),
    owners: new Map<string, string>(),
    /** Fail this many of the writes that give usage back, for this account. */
    failReturns: { id: "", times: 0 },
    /** Apply the next transaction, then report failure. */
    loseNextCommitAnswer: false,
  };
  const matches = (row: any, where: Record<string, any>) =>
    Object.entries(where).every(([field, want]) => {
      if (want instanceof Object && "gte" in want) return row[field] >= want.gte;
      if (want instanceof Object && "gt" in want)
        return row[field] !== null && row[field] > want.gt;
      return row[field] === want;
    });
  const client = (rows: () => Map<string, any>) => {
    const write = ({ where, data }: Write) => {
      const givesBack = Object.entries(data).some(
        ([field, change]) =>
          (field === "creditsRemaining" && change.increment) ||
          (field === "totalCreditsUsed" && change.decrement),
      );
      const fail = state.failReturns;
      if (givesBack && where.id === fail.id && fail.times > 0) {
        fail.times -= 1;
        throw new Error("database unavailable");
      }
      const found = [...rows().values()].filter((r) => matches(r, where));
      for (const row of found) {
        for (const [field, change] of Object.entries(data)) {
          row[field] += (change.increment ?? 0) - (change.decrement ?? 0);
        }
      }
      return { count: found.length };
    };
    return {
      user: {
        findUnique: async ({ where }: any) => {
          const row = rows().get(where.id);
          return row ? { ...row } : null;
        },
        updateMany: async (args: Write) => write(args),
        update: async (args: Write) => write(args),
      },
    };
  };
  const prisma = {
    ...client(() => state.rows),
    $transaction: async (work: (tx: unknown) => Promise<unknown>) => {
      const draft = new Map(
        [...state.rows].map(([id, row]) => [id, { ...row }]),
      );
      const result = await work(client(() => draft));
      state.rows = draft;
      if (state.loseNextCommitAnswer) {
        state.loseNextCommitAnswer = false;
        throw new Error("connection lost at commit");
      }
      return result;
    },
  };
  return { state, prisma };
});

vi.mock("@/lib/prisma", () => ({ prisma: db.prisma }));
vi.mock("@/lib/organization-credits", () => ({
  getOrganizationOwner: async (id: string) => db.state.owners.get(id) ?? id,
  getEffectiveSubscription: async () => ({
    id: "owner",
    subscriptionStatus: "TRIAL",
    creditsRemaining: 1,
    trialEndsAt: new Date("2099-01-01"),
  }),
}));
vi.mock("@/lib/services/integrations/ai-connections", () => ({
  listConfiguredAiConnections: async () => ({
    workspaceId: "ws-1",
    connections: [],
  }),
}));
vi.mock("@/lib/workspace/provider-connections", () => ({
  getWorkspaceForUser: async () => null,
  getProviderApiKey: async () => null,
  getProviderCredentials: async () => null,
  hasActiveOperatingProviderConnection: async () => false,
  META_API_BASE_URL: "http://localhost/unused",
  META_DEFAULT_CHAT_MODEL: "unused",
}));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: async () => null }));

import { takeReportAiKey } from "@/lib/ai/report-ai-key";

const request = () =>
  new NextRequest("http://localhost/api/reports", { method: "POST" });

const row = (id: string, over: Partial<Row>): Row => ({
  id,
  role: "ADMIN",
  managedById: null,
  subscriptionStatus: "TRIAL",
  trialEndsAt: new Date("2099-01-01"),
  creditsRemaining: 0,
  totalCreditsUsed: 0,
  ...over,
});

const usage = (id: string) => {
  const found = db.state.rows.get(id) as Row;
  return [found.creditsRemaining, found.totalCreditsUsed];
};

beforeEach(() => {
  vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-fake-placeholder-not-a-key");
  vi.spyOn(console, "error").mockImplementation(() => {});
  db.state.rows = new Map([
    ["owner", row("owner", { creditsRemaining: 1 })],
    [
      "tech",
      row("tech", {
        role: "USER",
        managedById: "owner",
        subscriptionStatus: null,
        trialEndsAt: null,
      }),
    ],
  ]);
  db.state.owners = new Map([["tech", "owner"]]);
  db.state.failReturns = { id: "", times: 0 };
  db.state.loseNextCommitAnswer = false;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const take = (userId: string) =>
  takeReportAiKey(request(), userId, "report-create");

describe("returning a report credit", () => {
  it("still returns it when the first write fails", async () => {
    const key = await take("owner");
    expect(usage("owner")).toEqual([0, 1]);
    db.state.failReturns = { id: "owner", times: 1 };
    // A route asks once.
    await key.refund();
    expect(usage("owner")).toEqual([1, 0]);
    await key.refund();
    expect(usage("owner")).toEqual([1, 0]);
  });

  it("returns a technician's charge whole when a later write fails once", async () => {
    const key = await take("tech");
    expect(usage("owner")).toEqual([0, 2]);
    expect(usage("tech")).toEqual([0, 1]);
    db.state.failReturns = { id: "tech", times: 1 };
    await key.refund();
    expect(usage("owner")).toEqual([1, 0]);
    expect(usage("tech")).toEqual([0, 0]);
  });

  it("writes nothing while the database stays down, and a later call returns it", async () => {
    const key = await take("tech");
    db.state.failReturns = { id: "tech", times: 100 };
    await key.refund();
    expect(usage("owner")).toEqual([0, 2]);
    expect(console.error).toHaveBeenCalled();
    db.state.failReturns = { id: "", times: 0 };
    await key.refund();
    expect(usage("owner")).toEqual([1, 0]);
    expect(usage("tech")).toEqual([0, 0]);
  });

  it("does not try again when the answer to the commit is lost", async () => {
    const key = await take("owner");
    db.state.loseNextCommitAnswer = true;
    await key.refund();
    await key.refund();
    expect(usage("owner")).toEqual([1, 0]);
    expect(console.error).toHaveBeenCalled();
  });

  it("returns what was taken even if the plan changed in the meantime", async () => {
    const key = await take("owner");
    (db.state.rows.get("owner") as Row).subscriptionStatus = "ACTIVE";
    await key.refund();
    expect(usage("owner")).toEqual([1, 0]);
  });

  it("returns one credit when asked twice at once", async () => {
    const key = await take("owner");
    await Promise.all([key.refund(), key.refund()]);
    expect(usage("owner")).toEqual([1, 0]);
  });
});
