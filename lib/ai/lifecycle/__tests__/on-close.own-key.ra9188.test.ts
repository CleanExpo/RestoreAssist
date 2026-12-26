/**
 * RA-9188 — the close summary is written with the business's own AI key, or it
 * is the standard template. No other key or model is used and no credit moves.
 *
 * The key lookup is the real one (getLatestAIIntegration). The database answers
 * only for the business's workspace ID, which is not its organisation ID, so a
 * lookup that mixes the two up finds nothing.
 */
import { inspect } from "node:util";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: vi.fn(), updateMany: vi.fn() },
    userInvite: { findFirst: vi.fn() },
    workspace: { findFirst: vi.fn() },
    integration: { findMany: vi.fn() },
    providerConnection: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
    },
    auditLog: { create: vi.fn() },
    inspection: { findUnique: vi.fn() },
    invoice: { findFirst: vi.fn() },
  },
}));
vi.mock("@/lib/ai/model-router", () => ({ routeAiRequest: vi.fn() }));
vi.mock("@/lib/credential-vault", () => ({
  decrypt: (stored: string) => stored,
  encrypt: (value: string) => value,
}));
vi.mock("@/lib/ai-provider", async (original) => ({
  ...(await original<typeof import("@/lib/ai-provider")>()),
  callAIProvider: vi.fn(),
}));

import { prisma } from "@/lib/prisma";
import { callAIProvider } from "@/lib/ai-provider";
import { routeAiRequest } from "@/lib/ai/model-router";
import { buildCloseSummary } from "../on-close";

const fn = (f: unknown) => f as ReturnType<typeof vi.fn>;
const KEY = "sk-ant-synthetic-business-key";
const DRAFT = "Written with the business key. IICRC S500:";

const owner = {
  id: "owner_1",
  role: "ADMIN",
  organizationId: "org_1",
  organization: { ownerId: "owner_1" },
  email: "owner@example.com",
  creditsRemaining: 5,
};

type Row = { provider: string; status: string; key: string };
function connections(...rows: Row[]) {
  fn(prisma.providerConnection.findMany).mockImplementation(
    async ({ where }: { where: { workspaceId: string } }) =>
      where.workspaceId === "ws_1"
        ? rows.map((r, i) => ({
            id: `pc_${i}`,
            provider: r.provider,
            status: r.status,
            lastValidatedAt: null,
            createdAt: new Date("2026-12-01"),
            updatedAt: new Date("2026-12-01"),
          }))
        : [],
  );
  fn(prisma.providerConnection.findUnique).mockImplementation(
    async ({
      where: { workspaceId_provider: k },
    }: {
      where: {
        workspaceId_provider: { workspaceId: string; provider: string };
      };
    }) => {
      const r = rows.find((row) => row.provider === k.provider);
      return r && k.workspaceId === "ws_1"
        ? {
            status: r.status,
            encryptedCredentials: JSON.stringify({ apiKey: r.key }),
          }
        : null;
    },
  );
}

function plan(status: "TRIAL" | "ACTIVE") {
  fn(prisma.user.findUnique).mockResolvedValue({
    ...owner,
    subscriptionStatus: status,
    trialEndsAt: status === "TRIAL" ? new Date("2099-01-01") : null,
  });
}

const run = () =>
  buildCloseSummary({ inspectionId: "ins_1", userId: "owner_1" });
const audit = () =>
  fn(prisma.auditLog.create).mock.calls.map((c) =>
    JSON.parse(c[0].data.changes),
  );

beforeEach(() => {
  vi.resetAllMocks();
  fn(prisma.auditLog.create).mockResolvedValue({ id: "audit_1" });
  fn(prisma.user.updateMany).mockResolvedValue({ count: 1 });
  fn(prisma.userInvite.findFirst).mockResolvedValue(null);
  fn(prisma.integration.findMany).mockResolvedValue([]);
  fn(prisma.workspace.findFirst).mockImplementation(
    async ({ where }: { where: { ownerId: string } }) =>
      where.ownerId === "owner_1" ? { id: "ws_1" } : null,
  );
  fn(prisma.inspection.findUnique).mockResolvedValue({
    id: "ins_1",
    inspectionNumber: "NIR-2026-12-0001",
    propertyAddress: "12 Main St, Brisbane QLD 4000",
    signedAt: new Date("2026-12-14T10:00:00.000Z"),
    claimType: "WATER",
    userId: "owner_1",
    createdAt: new Date("2026-12-10T00:00:00.000Z"),
    reportId: "rep_1",
  });
  fn(prisma.invoice.findFirst).mockResolvedValue({
    totalIncGST: 121000,
    gstAmount: 11000,
    currency: "AUD",
  });
  fn(routeAiRequest).mockResolvedValue({ text: "Written by another model." });
  fn(callAIProvider).mockResolvedValue(DRAFT);
  connections();
});

describe.each(["TRIAL", "ACTIVE"] as const)(
  "RA-9188: close summary on a %s plan",
  (status) => {
    beforeEach(() => plan(status));

    it("with a working key: written with that key, and the audit row names it", async () => {
      connections({ provider: "ANTHROPIC", status: "ACTIVE", key: KEY });

      const out = await run();

      expect(out).toMatchObject({ ok: true, source: "byok" });
      expect(out.ok && out.draft.text).toBe(DRAFT);
      expect(fn(callAIProvider).mock.calls[0][0]).toMatchObject({
        provider: "anthropic",
        apiKey: KEY,
      });
      expect(audit()).toEqual([{ source: "byok", provider: "anthropic" }]);
    });

    it("with no key: the standard template and no AI call", async () => {
      const out = await run();

      expect(out).toMatchObject({ ok: true, source: "fallback" });
      expect(out.ok && out.draft.text).toContain("Inspection NIR-2026-12-0001");
      expect(callAIProvider).not.toHaveBeenCalled();
      expect(audit()).toEqual([{ source: "fallback" }]);
    });

    it("when the key fails: the standard template, one attempt", async () => {
      connections({ provider: "ANTHROPIC", status: "ACTIVE", key: KEY });
      fn(callAIProvider).mockRejectedValue(new Error("401"));

      const out = await run();

      expect(callAIProvider).toHaveBeenCalledTimes(1);
      expect(out).toMatchObject({ ok: true, source: "fallback" });
      expect(audit()).toEqual([{ source: "fallback" }]);
    });

    it.each<[string, Row]>([
      ["a failed key", { provider: "ANTHROPIC", status: "FAILED", key: KEY }],
      ["a voice key", { provider: "ELEVENLABS", status: "ACTIVE", key: "v" }],
    ])("%s is not a working AI key: the standard template", async (_n, row) => {
      connections(row);

      const out = await run();

      expect(out).toMatchObject({ ok: true, source: "fallback" });
      expect(callAIProvider).not.toHaveBeenCalled();
    });

    it.each(["key", "no key", "failing key"])(
      "%s: no hosted model and no credit",
      async (which) => {
        if (which !== "no key") {
          connections({ provider: "ANTHROPIC", status: "ACTIVE", key: KEY });
        }
        if (which === "failing key") {
          fn(callAIProvider).mockRejectedValue(new Error("401"));
        }

        await run();

        expect(routeAiRequest).not.toHaveBeenCalled();
        expect(prisma.user.updateMany).not.toHaveBeenCalled();
      },
    );
  },
);

it("RA-9188: a failed key lookup gives the standard template, not an error", async () => {
  plan("ACTIVE");
  fn(prisma.workspace.findFirst).mockRejectedValue(new Error("db down"));

  expect(await run()).toMatchObject({ ok: true, source: "fallback" });
});

it("RA-9188: the key value never reaches the log", async () => {
  plan("ACTIVE");
  connections({ provider: "ANTHROPIC", status: "ACTIVE", key: KEY });
  fn(callAIProvider).mockRejectedValue(new Error(`bad key ${KEY}`));
  const log = vi.spyOn(console, "error").mockImplementation(() => {});

  await run();

  expect(log).toHaveBeenCalled();
  expect(inspect(log.mock.calls, { depth: 10 })).not.toContain(KEY);
  log.mockRestore();
});

it("RA-9188: an empty reply gives the standard template", async () => {
  plan("ACTIVE");
  connections({ provider: "ANTHROPIC", status: "ACTIVE", key: KEY });
  fn(callAIProvider).mockResolvedValue("  ");

  expect(await run()).toMatchObject({ ok: true, source: "fallback" });
});
