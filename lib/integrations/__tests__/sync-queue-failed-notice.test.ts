/**
 * When an invoice can never be synced to the accounting system, the notice
 * names the invoice. It must reach its business, not someone who made the
 * invoice there and has since moved to another business.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const w = vi.hoisted(() => ({
  worksFor: {} as Record<string, string>,
  provenOwner: "boss-1" as string | null,
  workspace: null as { ownerId: string } | null,
  told: [] as string[],
}));

vi.mock("@/lib/organization-credits", () => ({ getResourceTenantOwner: async () => w.provenOwner }));
vi.mock("@/lib/entitlements/require-addon", () => ({ getReadyWorkspaceOwnedBy: vi.fn() }));
vi.mock("@/lib/prisma", () => {
  const job = {
    id: "job-1",
    invoiceId: "inv-1",
    provider: "XERO",
    priority: "NORMAL",
    status: "PENDING",
    retryCount: 2,
  };
  return {
    prisma: {
      invoiceSyncJob: {
        count: async () => 0,
        findMany: async () => [job],
        findUnique: async () => job,
        updateMany: async () => ({ count: 1 }),
        update: async () => job,
      },
      invoice: {
        // The sync itself asks for line items; finding none there fails the job.
        findUnique: async ({ select }: { select?: Record<string, unknown> }) =>
          select?.invoiceNumber || select?.createdAt
            ? {
                id: "inv-1",
                userId: "maker-1",
                createdAt: new Date(),
                invoiceNumber: "INV-1",
                workspace: w.workspace,
              }
            : null,
      },
      user: {
        findUnique: async ({ where }: { where: { id: string } }) =>
          w.worksFor[where.id] ? { organization: { ownerId: w.worksFor[where.id] } } : null,
      },
      notification: {
        create: async ({ data }: { data: { userId: string } }) => {
          w.told.push(data.userId);
        },
      },
    },
  };
});

import { processNextBatch } from "../sync-queue";

beforeEach(() => {
  w.worksFor = {};
  w.provenOwner = "boss-1";
  w.workspace = null;
  w.told = [];
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("an invoice that can never be synced", () => {
  it("tells its maker while they work there", async () => {
    w.worksFor["maker-1"] = "boss-1";
    await processNextBatch();
    expect(w.told).toEqual(["maker-1"]);
  });

  it.each([
    ["linked to a workspace", { ownerId: "boss-1" }],
    ["with no workspace", null],
  ])("tells the owner once the maker has moved, for an invoice %s", async (_n, workspace) => {
    w.workspace = workspace;
    w.worksFor["maker-1"] = "boss-2";
    await processNextBatch();
    expect(w.told).toEqual(["boss-1"]);
  });

  it("tells nobody when its business cannot be proven", async () => {
    w.worksFor["maker-1"] = "boss-2";
    w.provenOwner = null;
    await processNextBatch();
    expect(w.told).toEqual([]);
  });
});
