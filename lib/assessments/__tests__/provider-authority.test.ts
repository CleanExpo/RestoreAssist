/**
 * The pilot authority lock keeps a database transaction open. Anything that
 * uses another connection while it is open waits for one, so inside it may run
 * only the provider request, or a save through the lock's own connection.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  open: false,
  hasKey: true,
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
          report: { sections: [{ heading: "Situation", body: "Wet." }] },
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
      create: async () => {
        h.log.push(h.open ? "request under lock" : "request without lock");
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
    beforeRequests: async (db) => {
      expect(db).toBe(tx);
      h.log.push("claim open");
    },
    requestStarting: () => h.log.push("request starting"),
    costKnown: (usd) => h.log.push(`cost ${usd > 0}`),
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
    const closed = { ...pilot(), beforeRequests: async () => { throw lost(); } };
    await expect(generate({ enhanceWithAi: true, pilot: closed })).rejects.toThrow("no authority");
    expect(h.log).toEqual(["read job", "read key", "lock", "unlock"]);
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
  });
});
