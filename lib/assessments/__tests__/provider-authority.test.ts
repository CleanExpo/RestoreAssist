/**
 * The pilot authority lock keeps a database transaction open. Anything that
 * uses another connection while it is open waits for one, so inside it may run
 * only the provider request, or a save through the lock's own connection.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  open: false,
  hasKey: true,
  sections: 1,
  replies: [] as unknown[],
  timeouts: [] as unknown[],
  log: [] as string[],
  use(what: string) {
    if (h.open) throw new Error(`${what} used the database under the lock`);
    h.log.push(what);
  },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    assessmentGeneration: {
      create: async () => (h.use("save"), { id: "gen-1" }),
      update: async () => h.use("save payload"),
    },
  },
}));
vi.mock("@/lib/pilot-tester/budget-contract", () => ({
  PilotContractError: class extends Error {
    constructor(_status: number, _code: string, message: string) {
      super(message);
    }
  },
}));
vi.mock("../registry", () => ({
  getDomainPlugin: () => ({
    generate: async () => {
      h.use("read job");
      return {
        ok: true,
        data: {
          report: { sections: Array.from({ length: h.sections }, () => ({ heading: "Situation", body: "Wet." })) },
          scope: { items: [] },
          estimate: { lines: [] },
          citations: [],
          meta: { modelUsed: null, latencyMs: 1, costEstimateUsd: null, workspaceId: "ws" },
        },
      };
    },
  }),
}));
vi.mock("@/lib/ai/resolve-workspace-ai-key", () => ({
  resolveWorkspaceAiKey: async () => {
    h.use("read key");
    if (!h.hasKey) throw new Error("no key");
    return { workspaceId: "ws", apiKey: "test" };
  },
}));
vi.mock("@/lib/ai/budget-guard", () => ({
  reserveWorkspaceBudget: async () => (h.use("hold budget"), { ok: true, reservationId: "hold" }),
}));
vi.mock("@/lib/usage/log-usage", () => ({ settleAiUsage: async () => h.use("settle") }));
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = {
      create: async (_body: unknown, options?: { timeout: number; signal: AbortSignal }) => {
        h.log.push(h.open ? "request under lock" : "request without lock");
        h.timeouts.push(options?.signal && options.timeout);
        const next = h.replies.shift();
        if (next instanceof Error) throw next;
        if (next) return next;
        return {
          content: [{ type: "text", text: '{"body":"The floor is wet."}' }],
          usage: { input_tokens: 10, output_tokens: 10 },
        };
      },
    };
  },
}));

import { PilotContractError } from "@/lib/pilot-tester/budget-contract";
import { generateAssessment, type PilotGeneration } from "../generate";

const tx = {
  assessmentGeneration: {
    create: async () => (h.log.push("save in lock"), { id: "gen-1" }),
    update: async () => h.log.push("save payload in lock"),
  },
};
const lost = () => new PilotContractError(404, "PILOT_SANDBOX_NOT_FOUND", "no authority");

/** `held` says, for each time the lock is asked for, whether the caller still has authority. */
function pilot(...held: boolean[]): PilotGeneration {
  return {
    withAuthority: async (operation) => {
      if (held.shift() === false) throw lost();
      h.open = true;
      h.log.push("lock");
      try {
        return await operation(tx as never);
      } finally {
        h.open = false;
        h.log.push("unlock");
      }
    },
    beforeRequest: async (db) => {
      expect(db).toBe(tx);
      h.log.push("claim open");
      return 5_000;
    },
    requestStarting: () => h.log.push("request starting"),
    costKnown: async (db, usd) => {
      expect(db).toBe(tx);
      h.log.push(`cost ${usd > 0}`);
    },
    onSave: async (db, id) => {
      expect(db).toBe(tx);
      h.log.push(`link ${id}`);
    },
  };
}
const generate = (over: Partial<Parameters<typeof generateAssessment>[0]>) =>
  generateAssessment({ inspectionId: "job", domain: "WATER", workspaceId: "ws", userId: "user", ...over });

const SENT = ["lock", "claim open", "request starting", "request under lock", "cost true", "unlock"];
const SAVED = ["lock", "save in lock", "save payload in lock", "link gen-1", "unlock"];

beforeEach(() => {
  h.open = false;
  h.hasKey = true;
  h.sections = 1;
  h.replies = [];
  h.timeouts = [];
  h.log.length = 0;
});

describe("a pilot assessment under its authority lock", () => {
  it("sends in one lock and saves in another", async () => {
    const out = await generate({ enhanceWithAi: true, pilot: pilot() });

    expect(out.ok && out.result.report.sections[0].body).toBe("The floor is wet.");
    expect(h.log).toEqual(["read job", "read key", ...SENT, ...SAVED]);
  });

  it("sends nothing without a key", async () => {
    h.hasKey = false;
    await generate({ enhanceWithAi: true, pilot: pilot() });
    expect(h.log).toEqual(["read job", "read key", ...SAVED]);
  });

  it("sends nothing without AI", async () => {
    await generate({ pilot: pilot() });
    expect(h.log).toEqual(["read job", ...SAVED]);
  });

  it.each([
    ["before the request", true, [false], ["read job", "read key"]],
    ["during the request", true, [true, false], ["read job", "read key", ...SENT]],
    ["before a save with no AI", false, [false], ["read job"]],
  ])("saves nothing when authority goes %s", async (_when, enhanceWithAi, held, log) => {
    await expect(generate({ enhanceWithAi, pilot: pilot(...held) })).rejects.toThrow("no authority");
    expect(h.log).toEqual(log);
  });

  it("sends and saves nothing when the claim is no longer open", async () => {
    const closed = { ...pilot(), beforeRequest: async () => { throw lost(); } };
    await expect(generate({ enhanceWithAi: true, pilot: closed })).rejects.toThrow("no authority");
    expect(h.log).toEqual(["read job", "read key", "lock", "unlock"]);
  });

  /** A claim that is open for only `requests` requests. */
  const openFor = (requests: number): PilotGeneration => {
    const open = pilot();
    return {
      ...open,
      beforeRequest: async (db) => {
        if (requests-- === 0) throw lost();
        return open.beforeRequest(db);
      },
    };
  };
  const REQUEST = ["claim open", "request starting", "request under lock"];

  it("checks the claim before each section and gives the request the time it has left", async () => {
    h.sections = 3;
    await generate({ enhanceWithAi: true, pilot: pilot() });
    expect(h.log).toEqual(["read job", "read key", "lock", ...REQUEST, ...REQUEST, ...REQUEST, "cost true", "unlock", ...SAVED]);
    expect(h.timeouts).toEqual([5_000, 5_000, 5_000]);
  });

  it("stops when the claim ends between sections, and keeps what it has and what it cost", async () => {
    h.sections = 3;
    const costs: number[][] = [];
    const out = await generate({ enhanceWithAi: true, pilot: { ...openFor(1), costKnown: async (_tx, ...usd) => { costs.push(usd); } } });
    expect(out.ok && out.result.report.sections.map((section) => section.body)).toEqual(["The floor is wet.", "Wet.", "Wet."]);
    expect(h.timeouts).toHaveLength(1);
    // Ten tokens each way: nothing is added for the sections not sent.
    expect(costs).toEqual([[expect.closeTo(0.00006, 10), 0]]);
  });

  it("tells what is proven apart from what is only held", async () => {
    h.sections = 2;
    h.replies = [new Error("timed out")];
    const costs: number[][] = [];
    await generate({ enhanceWithAi: true, pilot: { ...pilot(), costKnown: async (_tx, ...usd) => { costs.push(usd); } } });
    // The first request may have been charged; the second was ten tokens each way.
    expect(costs).toEqual([[expect.closeTo(0.00006, 10), expect.closeTo(0.004, 10)]]);
  });

  it.each([
    ["billed", { input_tokens: 10, output_tokens: 10 }, 0.00006, 0],
    ["unknown", undefined, 0, 0.004],
  ])("counts a reply it cannot read once, with its cost %s", async (_cost, usage, proven, uncertain) => {
    h.replies = [{ usage }];
    const costs: number[][] = [];
    await generate({ enhanceWithAi: true, pilot: { ...pilot(), costKnown: async (_tx, ...usd) => { costs.push(usd); } } });
    expect(costs).toEqual([[expect.closeTo(proven, 10), expect.closeTo(uncertain, 10)]]);
  });

  it("does not repeat a refused request once the claim has ended", async () => {
    h.replies = [Object.assign(new Error("busy"), { status: 429, headers: { "retry-after": "0" } })];
    const costs: number[][] = [];
    await generate({ enhanceWithAi: true, pilot: { ...openFor(1), costKnown: async (_tx, ...usd) => { costs.push(usd); } } });
    expect(h.timeouts).toHaveLength(1);
    expect(costs).toEqual([[0, 0]]);
  });

  it("reports a save that fails for another reason", async () => {
    const failing = { ...pilot(), onSave: async () => { throw new Error("connection lost"); } };
    await expect(generate({ pilot: failing })).resolves.toMatchObject({ ok: false, code: "PERSISTENCE_FAILED" });
  });

  it("uses no lock for an ordinary assessment", async () => {
    await generate({ enhanceWithAi: true });
    expect(h.log).toEqual([
      "read job", "read key", "hold budget", "request without lock", "settle", "save", "save payload",
    ]);
    expect(h.timeouts).toEqual([undefined]);
  });
});
