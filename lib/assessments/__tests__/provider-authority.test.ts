/**
 * The pilot authority lock keeps a database transaction open. Anything else
 * that uses the database while it is open waits for a second connection, so
 * only the provider request may run inside it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  open: false,
  log: [] as string[],
  use(what: string) {
    if (h.open) throw new Error(`${what} used the database under the lock`);
    h.log.push(what);
  },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    assessmentGeneration: {
      create: vi.fn(async () => (h.use("save"), { id: "gen-1" })),
      update: vi.fn(async () => h.use("save payload")),
    },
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
  resolveWorkspaceAiKey: async () => (h.use("read key"), { workspaceId: "ws", apiKey: "test" }),
}));
vi.mock("@/lib/ai/budget-guard", () => ({
  reserveWorkspaceBudget: async () => h.use("hold budget"),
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

import { generateAssessment } from "../generate";

const args = {
  inspectionId: "job",
  domain: "WATER" as const,
  workspaceId: "ws",
  userId: "user",
  pilotAccounting: true,
};

async function withProviderAuthority<T>(request: () => Promise<T>): Promise<T> {
  h.open = true;
  h.log.push("lock");
  try {
    return await request();
  } finally {
    h.open = false;
    h.log.push("unlock");
  }
}

beforeEach(() => {
  h.open = false;
  h.log.length = 0;
});

describe("generateAssessment under provider authority", () => {
  it("runs only the provider request under the lock", async () => {
    const out = await generateAssessment({ ...args, enhanceWithAi: true, withProviderAuthority });

    expect(out.ok && out.result.report.sections[0].body).toBe("The floor is wet.");
    expect(h.log).toEqual([
      "read job", "read key", "lock", "request under lock", "unlock", "save", "save payload",
    ]);
  });

  it("checks authority before saving when there is nothing to send", async () => {
    await generateAssessment({ ...args, withProviderAuthority });
    expect(h.log).toEqual(["read job", "lock", "unlock", "save", "save payload"]);
  });

  it("saves nothing when authority has gone", async () => {
    await expect(
      generateAssessment({
        ...args,
        enhanceWithAi: true,
        withProviderAuthority: async () => {
          throw new Error("no authority");
        },
      }),
    ).rejects.toThrow("no authority");
    expect(h.log).toEqual(["read job", "read key"]);
  });
});
