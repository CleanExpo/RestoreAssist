/**
 * An invoice sent to the accounting system through the queue: asked for again
 * it goes again, and it is done only when both sides agree on the total.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const w = vi.hoisted(() => ({
  job: {} as Record<string, unknown>,
  invoice: {} as Record<string, unknown>,
  total: 110 as number | undefined,
}));
const syncInvoiceToXero = vi.hoisted(() => vi.fn());
vi.mock("../xero", () => ({ syncInvoiceToXero }));
vi.mock("@/lib/services/integrations/select-oauth", () => ({
  selectOAuthIntegration: async () => ({ ok: true, data: { id: "i", provider: "XERO" } }),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    invoiceSyncJob: {
      count: async () => 0,
      findMany: async () => (w.job.status === "PENDING" ? [{ ...w.job }] : []),
      findUnique: async () => ({ ...w.job }),
      create: vi.fn(),
      update: async ({ data }: { data: object }) => Object.assign(w.job, data),
      updateMany: async ({ where, data }: { where: { status?: string }; data: object }) => {
        if (where.status && where.status !== w.job.status) return { count: 0 };
        Object.assign(w.job, data);
        return { count: 1 };
      },
    },
    invoice: {
      findUnique: async () => ({ ...w.invoice }),
      update: async ({ data }: { data: object }) => Object.assign(w.invoice, data),
    },
    invoiceAuditLog: { create: async () => ({}) },
  },
}));

import { externalTotalProblem } from "../external-total";
import { processNextBatch, queueInvoiceSync } from "../sync-queue";

beforeEach(() => {
  w.job = { id: "job-1", invoiceId: "inv-1", provider: "XERO", priority: "NORMAL", status: "PENDING", retryCount: 0 };
  w.invoice = { id: "inv-1", userId: "owner", workspaceId: null, currency: "AUD", totalIncGST: 11000, lineItems: [{}, {}] };
  w.total = 110;
  syncInvoiceToXero.mockReset().mockImplementation(async () => ({ invoiceId: "xero-1", provider: "xero", total: w.total }));
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("asking for an invoice to be sent again", () => {
  it.each(["COMPLETED", "FAILED"])("queues it again once the last try is %s", async (status) => {
    Object.assign(w.job, { status, retryCount: 3, errorMessage: "boom" });
    expect(await queueInvoiceSync("inv-1", "XERO", "HIGH")).toBe("job-1");
    expect(w.job).toMatchObject({ status: "PENDING", priority: "HIGH", retryCount: 0, errorMessage: null });
  });

  it("leaves one that is being sent alone", async () => {
    w.job.status = "PROCESSING";
    await queueInvoiceSync("inv-1", "XERO", "HIGH");
    expect(w.job.status).toBe("PROCESSING");
  });
});

describe("the total that comes back", () => {
  it("is done when it agrees, and keeps which invoice it is there", async () => {
    await processNextBatch();
    expect(w.job.status).toBe("COMPLETED");
    expect(w.invoice.externalInvoiceId).toBe("xero-1");
  });

  it("is not done when it differs, and the next try changes the same one", async () => {
    w.total = 121;
    await processNextBatch();
    expect(w.job).toMatchObject({ status: "PENDING", retryCount: 1 });
    expect(w.job.errorMessage).toMatch(/\$121\.00 and here it is \$110\.00/);
    await processNextBatch();
    expect(syncInvoiceToXero.mock.calls.at(-1)![0]).toMatchObject({ externalInvoiceId: "xero-1" });
  });

  it("may be a cent out for each line with tax, and must be there to agree", () => {
    const invoice = { totalIncGST: 11000, lineItems: [{ gstRate: 10 }, { gstRate: 10 }] };
    expect(externalTotalProblem(invoice, { total: 110.02 })).toBeNull();
    expect(externalTotalProblem(invoice, { total: 109.97 })).toMatch(/different|here it is/);
    expect(externalTotalProblem(invoice, {})).toMatch(/couldn't be read/);
    const untaxed = { totalIncGST: 11000, lineItems: [{ gstRate: 0 }] };
    expect(externalTotalProblem(untaxed, { total: 110 })).toBeNull();
    expect(externalTotalProblem(untaxed, { total: 110.01 })).toMatch(/here it is/);
  });
});
