/**
 * RA-7645 — /api/cron/sync-xero-payments fallback poll.
 *
 * When the poll finds an invoice Xero reports as paid, it must copy Xero's own
 * AmountPaid / AmountDue (dollars) onto the invoice (cents). Before RA-7645 it
 * flipped the status to PAID and left amountPaid at 0 and amountDue at the full
 * total, so the invoice said PAID and "$X owing" at the same time.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const processXeroWebhookBatch = vi.fn();
const getValidXeroAccessToken = vi.fn();
const integrationFindMany = vi.fn();
const invoiceFindMany = vi.fn();
const invoiceUpdate = vi.fn();
const invoiceUpdateMany = vi.fn();
const cronJobRunFindFirst = vi.fn();
const cronJobRunCreate = vi.fn();
const cronJobRunUpdate = vi.fn();

vi.mock("@/lib/integrations/xero/webhook-processor", () => ({
  processXeroWebhookBatch: (...a: unknown[]) => processXeroWebhookBatch(...a),
}));
const pushPaymentsToXero = vi.fn();
vi.mock("@/lib/integrations/xero/payment-push", () => ({
  pushPaymentsToXero: (...a: unknown[]) => pushPaymentsToXero(...a),
}));
vi.mock("@/lib/services/xero/credentials", () => ({
  getValidXeroAccessToken: (...a: unknown[]) => getValidXeroAccessToken(...a),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    // D-030: the crons ask the owner's integration access before dispatch;
    // every connection here belongs to a paying owner.
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => ({
        id: where.id, role: "ADMIN", organization: null,
        subscriptionStatus: "ACTIVE", subscriptionPlan: null,
        subscriptionEndsAt: null, trialEndsAt: null, lifetimeAccess: false,
      }),
    },
    integration: { findMany: (...a: unknown[]) => integrationFindMany(...a) },
    invoice: {
      findMany: (...a: unknown[]) => invoiceFindMany(...a),
      update: (...a: unknown[]) => invoiceUpdate(...a),
      updateMany: (...a: unknown[]) => invoiceUpdateMany(...a),
    },
    cronJobRun: {
      findFirst: (...a: unknown[]) => cronJobRunFindFirst(...a),
      create: (...a: unknown[]) => cronJobRunCreate(...a),
      update: (...a: unknown[]) => cronJobRunUpdate(...a),
    },
    // RA-7774: runCronJob claims a run in a transaction under an advisory lock.
    $executeRaw: async () => 0,
    $transaction(claim: (tx: unknown) => unknown) {
      return claim(this);
    },
  },
}));

import { GET } from "../route";

const SECRET = "test-cron-secret";

function authorisedRequest() {
  return new NextRequest("http://localhost/api/cron/sync-xero-payments", {
    method: "GET",
    headers: { authorization: `Bearer ${SECRET}` },
  });
}

function xeroReturns(invoice: Record<string, unknown>) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ Invoices: [invoice] }),
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.CRON_SECRET = SECRET;
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("External network denied"); }));
  cronJobRunFindFirst.mockResolvedValue(null);
  cronJobRunCreate.mockResolvedValue({ id: "run_1" });
  cronJobRunUpdate.mockResolvedValue({});
  processXeroWebhookBatch.mockResolvedValue({ processed: 0, failed: 0, skipped: 0 });
  getValidXeroAccessToken.mockResolvedValue({ ok: true, data: "xero-token" });
  integrationFindMany.mockResolvedValue([
    { id: "integ-1", provider: "XERO", name: "Xero", status: "CONNECTED", workspaceId: null, tenantId: "tenant-1", userId: "user-1" },
  ]);
  invoiceFindMany.mockResolvedValue([{ id: "inv-1", externalInvoiceId: "xero-inv-1" }]);
  invoiceUpdate.mockResolvedValue({});
  invoiceUpdateMany.mockResolvedValue({ count: 1 });
  pushPaymentsToXero.mockResolvedValue({ sent: 0, failed: 0, skipped: 0 });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("GET /api/cron/sync-xero-payments — polled payment amounts", () => {
  it("copies Xero's AmountPaid and AmountDue onto a paid invoice, in cents", async () => {
    xeroReturns({
      Status: "PAID",
      AmountPaid: 1100.55,
      AmountDue: 0,
      FullyPaidOnDate: "2026-09-01T00:00:00",
    });

    const response = await GET(authorisedRequest());

    expect(response.status).toBe(200);
    expect(invoiceUpdate).toHaveBeenCalledTimes(1);
    expect(invoiceUpdate).toHaveBeenCalledWith({
      where: { id: "inv-1", userId: "user-1", workspaceId: null, externalInvoiceId: "xero-inv-1", externalSyncProvider: { in: ["XERO", "xero"] } },
      data: expect.objectContaining({
        status: "PAID",
        amountPaid: 110055,
        amountDue: 0,
      }),
    });
  });

  it("takes Xero's paid figure, not the invoice total, when a credit covered part of it", async () => {
    // $1,000 invoice: $250 credit note applied, $750 paid. AmountDue is 0 so
    // the poll settles it, but only $750 was paid.
    xeroReturns({ Status: "PAID", Total: 1000, AmountPaid: 750, AmountCredited: 250, AmountDue: 0 });

    await GET(authorisedRequest());

    const data = invoiceUpdate.mock.calls[0]?.[0]?.data as Record<string, unknown>;
    expect(data.amountPaid).toBe(75000);
    expect(data.amountDue).toBe(0);
  });

  it("marks a part-paid invoice PARTIALLY_PAID with Xero's figures (CRM audit fix 6)", async () => {
    invoiceFindMany.mockResolvedValue([
      { id: "inv-1", externalInvoiceId: "xero-inv-1", status: "SENT", totalIncGST: 100000, amountPaid: 0, amountDue: 100000 },
    ]);
    xeroReturns({ Status: "AUTHORISED", AmountPaid: 400, AmountDue: 600 });

    await GET(authorisedRequest());

    expect(invoiceUpdateMany).toHaveBeenCalledWith({
      // Written only over the balance that was read (RA-9211).
      where: { id: "inv-1", userId: "user-1", workspaceId: null, externalInvoiceId: "xero-inv-1", externalSyncProvider: { in: ["XERO", "xero"] }, status: "SENT", amountPaid: 0, amountDue: 100000 },
      data: { status: "PARTIALLY_PAID", amountPaid: 40000, amountDue: 60000 },
    });
  });

  it("keeps a payment recorded here that Xero does not hold (RA-9211)", async () => {
    // $1,000 invoice, $500 cash recorded here, only $200 known to Xero.
    invoiceFindMany.mockResolvedValue([
      { id: "inv-1", externalInvoiceId: "xero-inv-1", status: "PARTIALLY_PAID", totalIncGST: 100000, amountPaid: 50000, amountDue: 50000 },
    ]);
    xeroReturns({ Status: "AUTHORISED", AmountPaid: 200, AmountDue: 800 });

    await GET(authorisedRequest());

    expect(invoiceUpdate).not.toHaveBeenCalled();
    expect(invoiceUpdateMany).not.toHaveBeenCalled();
  });

  it("keeps paid plus owing equal to the total when Xero holds a credit note (RA-9211)", async () => {
    // $1,000 invoice: $250 credit note and $400 paid in Xero, $350 owing.
    invoiceFindMany.mockResolvedValue([
      { id: "inv-1", externalInvoiceId: "xero-inv-1", status: "SENT", totalIncGST: 100000, amountPaid: 0, amountDue: 100000 },
    ]);
    xeroReturns({ Status: "AUTHORISED", AmountPaid: 400, AmountCredited: 250, AmountDue: 350 });

    await GET(authorisedRequest());

    expect(invoiceUpdateMany.mock.calls[0][0].data).toEqual({
      status: "PARTIALLY_PAID", amountPaid: 65000, amountDue: 35000,
    });
  });

  it("leaves a part-paid invoice alone when nothing changed", async () => {
    invoiceFindMany.mockResolvedValue([
      { id: "inv-1", externalInvoiceId: "xero-inv-1", status: "PARTIALLY_PAID", totalIncGST: 100000, amountPaid: 40000, amountDue: 60000 },
    ]);
    xeroReturns({ Status: "AUTHORISED", AmountPaid: 400, AmountDue: 600 });

    await GET(authorisedRequest());

    expect(invoiceUpdate).not.toHaveBeenCalled();
    expect(invoiceUpdateMany).not.toHaveBeenCalled();
  });

  it("applies a credit note when nothing has been paid yet (RA-9211)", async () => {
    invoiceFindMany.mockResolvedValue([
      { id: "inv-1", externalInvoiceId: "xero-inv-1", status: "SENT", totalIncGST: 100000, amountPaid: 0, amountDue: 100000 },
    ]);
    xeroReturns({ Status: "AUTHORISED", AmountPaid: 0, AmountCredited: 250, AmountDue: 750 });

    await GET(authorisedRequest());

    expect(invoiceUpdateMany.mock.calls[0][0].data).toMatchObject({ amountDue: 75000 });
  });

  it("does not take a cent of rounding for a payment (RA-9211)", async () => {
    invoiceFindMany.mockResolvedValue([
      { id: "inv-1", externalInvoiceId: "xero-inv-1", status: "SENT", totalIncGST: 100000, amountPaid: 0, amountDue: 100000 },
    ]);
    xeroReturns({ Status: "AUTHORISED", AmountPaid: 0, AmountCredited: 0, AmountDue: 999.99 });

    await GET(authorisedRequest());

    expect(invoiceUpdateMany).not.toHaveBeenCalled();
  });

  it.each(["VOIDED", "DELETED"])("does not mark an invoice paid because Xero shows it %s (RA-9211)", async (Status) => {
    xeroReturns({ Status, AmountPaid: 0, AmountDue: 0 });

    await GET(authorisedRequest());

    expect(invoiceUpdate).not.toHaveBeenCalled();
    expect(invoiceUpdateMany).not.toHaveBeenCalled();
  });

  it("polls invoices the client has viewed, not only sent ones", async () => {
    await GET(authorisedRequest());
    const status = invoiceFindMany.mock.calls[0][0].where.status;
    expect(status.in).toContain("VIEWED");
  });

  it("does not touch an invoice Xero still shows as unpaid", async () => {
    xeroReturns({ Status: "AUTHORISED", AmountPaid: 0, AmountDue: 500 });

    await GET(authorisedRequest());

    expect(invoiceUpdate).not.toHaveBeenCalled();
    expect(invoiceUpdateMany).not.toHaveBeenCalled();
  });
});

it("does not poll a mislabeled AI row or scan another workspace's invoices", async () => {
  integrationFindMany.mockResolvedValue([{ id: "ai", provider: "XERO", name: "OpenAI GPT", icon: "[ra:ai]", tenantId: "tenant", userId: "user-1", workspaceId: null }]);
  await GET(authorisedRequest());
  expect(getValidXeroAccessToken).not.toHaveBeenCalled(); expect(invoiceFindMany).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
});
it("uses exact personal workspace scope and does not treat a malformed response as a settled invoice", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ error: "synthetic malformed" }) }));
  await GET(authorisedRequest());
  expect(invoiceFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ workspaceId: null, userId: "user-1", externalSyncProvider: { in: ["XERO", "xero"] } }) }));
  expect(invoiceUpdate).not.toHaveBeenCalled();
  expect(invoiceUpdateMany).not.toHaveBeenCalled();
});

// RA-8446: the readiness owner (getOAuthReadiness), not status === CONNECTED, picks the rows.
describe("readiness comes from the owner", () => {
  it("asks SQL only for rows the owner could call ready, with credentials present", async () => {
    await GET(authorisedRequest());
    expect(integrationFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        provider: "XERO",
        status: { in: ["CONNECTED", "SYNCING", "ERROR"] },
        accessToken: { not: null, notIn: [""] },
      }),
    }));
  });

  it("skips a CONNECTED row with no Xero organisation", async () => {
    integrationFindMany.mockResolvedValue([
      { id: "no-org", provider: "XERO", name: "Xero", status: "CONNECTED", tenantId: null, userId: "user-1", workspaceId: null },
    ]);
    await GET(authorisedRequest());
    expect(getValidXeroAccessToken).not.toHaveBeenCalled();
    expect(invoiceFindMany).not.toHaveBeenCalled();
  });

  it("polls a SYNCING row the owner calls ready", async () => {
    integrationFindMany.mockResolvedValue([
      { id: "busy", provider: "XERO", name: "Xero", status: "SYNCING", tenantId: "tenant-1", userId: "user-1", workspaceId: null },
    ]);
    xeroReturns({ Status: "AUTHORISED", AmountPaid: 0, AmountDue: 500 });
    await GET(authorisedRequest());
    expect(getValidXeroAccessToken).toHaveBeenCalledWith("busy", expect.objectContaining({ expectedTenantId: "tenant-1" }));
    expect(invoiceFindMany).toHaveBeenCalled();
  });
});

describe("payments recorded in RestoreAssist go to Xero (CRM audit fix 2)", () => {
  it("pushes for each ready integration with its own scope and token, before polling", async () => {
    await GET(authorisedRequest());
    expect(pushPaymentsToXero).toHaveBeenCalledWith(
      { id: "integ-1", userId: "user-1", workspaceId: null, tenantId: "tenant-1" },
      "xero-token",
    );
    expect(pushPaymentsToXero.mock.invocationCallOrder[0]).toBeLessThan(
      invoiceFindMany.mock.invocationCallOrder[0],
    );
  });

  it("a push failure does not stop the poll", async () => {
    pushPaymentsToXero.mockRejectedValue(new Error("Xero down"));
    xeroReturns({ Status: "PAID", AmountPaid: 10, AmountDue: 0 });
    const res = await GET(authorisedRequest());
    expect(res.status).toBe(200);
    expect(invoiceUpdate).toHaveBeenCalled();
  });
});

