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

const closeLeftOpenCheckouts = vi.fn();
const processXeroWebhookBatch = vi.fn();
const getValidXeroAccessToken = vi.fn();
const integrationFindMany = vi.fn();
const invoiceFindMany = vi.fn();
const invoiceUpdate = vi.fn();
const invoicePaymentCreate = vi.fn();
let invoiceTotal = 0;
let invoiceCount = 1;
const cronJobRunFindFirst = vi.fn();
const cronJobRunCreate = vi.fn();
const cronJobRunUpdate = vi.fn();

vi.mock("@/lib/invoices/left-open-checkouts", () => ({
  closeLeftOpenCheckouts: () => closeLeftOpenCheckouts(),
}));
vi.mock("@/lib/integrations/xero/webhook-processor", () => ({
  processXeroWebhookBatch: (...a: unknown[]) => processXeroWebhookBatch(...a),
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
      // RA-8807: the settle owner re-reads the invoice under a row lock.
      findFirst: async () => ({ status: "SENT", amountPaid: 0, amountDue: invoiceTotal, totalIncGST: invoiceTotal, lineItems: [], currency: "AUD", userId: "user-1" }),
      count: async () => invoiceCount,
    },
    invoicePayment: {
      create: (...a: unknown[]) => invoicePaymentCreate(...a),
      findMany: async () => [],
      aggregate: async () => ({ _sum: { amount: null } }),
    },
    invoiceAuditLog: { create: async () => ({}), findFirst: async () => null },
    $queryRaw: async () => [],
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
      json: async () => ({ Invoices: [{
        InvoiceID: "xero-inv-1", AmountCredited: 0, Total: Number(invoice.AmountPaid) + Number(invoice.AmountDue),
        Payments: invoice.AmountPaid ? [{ PaymentID: "pay-1", Amount: invoice.AmountPaid }] : [], ...invoice,
      }] }),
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
  closeLeftOpenCheckouts.mockResolvedValue(0);
  processXeroWebhookBatch.mockResolvedValue({ processed: 0, failed: 0, skipped: 0 });
  getValidXeroAccessToken.mockResolvedValue({ ok: true, data: "xero-token" });
  integrationFindMany.mockResolvedValue([
    { id: "integ-1", provider: "XERO", name: "Xero", status: "CONNECTED", workspaceId: null, tenantId: "tenant-1", userId: "user-1" },
  ]);
  invoiceFindMany.mockResolvedValue([{ id: "inv-1", externalInvoiceId: "xero-inv-1" }]);
  invoiceUpdate.mockResolvedValue({});
  invoiceTotal = 100_000;
  invoiceCount = 1;
  invoicePaymentCreate.mockResolvedValue({ id: "payment-row" });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("GET /api/cron/sync-xero-payments — polled payment amounts", () => {
  it("copies Xero's AmountPaid and AmountDue onto a paid invoice, in cents", async () => {
    invoiceTotal = 110_055;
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
    xeroReturns({ Status: "PAID", Total: 1000, AmountPaid: 750, AmountCredited: 250, AmountDue: 0,
      CreditNotes: [{ CreditNoteID: "cn-1", AppliedAmount: 250 }] });

    await GET(authorisedRequest());

    const data = invoiceUpdate.mock.calls[0]?.[0]?.data as Record<string, unknown>;
    expect(data.amountPaid).toBe(75000);
    expect(data.amountDue).toBe(0);
    expect(invoicePaymentCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ amount: 75000 }) }),
    );
  });

  it("does not touch an invoice Xero still shows as unpaid", async () => {
    xeroReturns({ Status: "AUTHORISED", AmountPaid: 0, AmountDue: 500 });

    await GET(authorisedRequest());

    expect(invoiceUpdate).not.toHaveBeenCalled();
  });
});

it("reads the next page of invoices on each run, so none waits for ever", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  invoiceFindMany.mockResolvedValue([]);
  invoiceCount = 120;
  const skips = [];
  for (let run = 0; run < 4; run++) {
    vi.setSystemTime(new Date(Date.UTC(2027, 0, 1, 0, run * 15)));
    await GET(authorisedRequest());
    const { skip, take, orderBy } = invoiceFindMany.mock.calls.at(-1)![0];
    expect({ take, orderBy }).toEqual({ take: 50, orderBy: { id: "asc" } });
    skips.push(skip);
  }
  vi.useRealTimers();
  expect(new Set(skips.slice(0, 3))).toEqual(new Set([0, 50, 100]));
  expect(skips[3]).toBe(skips[0]);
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
});

describe("payment pages left open by a stopped writer", () => {
  it("are checked for every business, whether or not any uses Xero", async () => {
    integrationFindMany.mockResolvedValue([]);
    closeLeftOpenCheckouts.mockResolvedValue(3);
    const body = await (await GET(authorisedRequest())).json();
    expect(closeLeftOpenCheckouts).toHaveBeenCalledTimes(1);
    expect(body.metadata.checkoutsChecked).toBe(3);
  });

  it("are checked before anything that can fail or run long", async () => {
    integrationFindMany.mockRejectedValue(new Error("database unavailable"));
    await expect(GET(authorisedRequest())).rejects.toThrow(/failed/);
    expect(closeLeftOpenCheckouts.mock.invocationCallOrder[0]).toBeLessThan(
      processXeroWebhookBatch.mock.invocationCallOrder[0],
    );
  });

  it("when they cannot be checked: payments still sync, and the run is recorded as failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    closeLeftOpenCheckouts.mockRejectedValue(new Error("audit log unavailable"));
    xeroReturns({ Status: "PAID", AmountPaid: 1000, AmountDue: 0 });
    await expect(GET(authorisedRequest())).rejects.toThrow(/failed/);
    expect(invoiceUpdate).toHaveBeenCalledTimes(1);
    expect(cronJobRunUpdate.mock.calls.at(-1)?.[0]?.data.status).toBe("failed");
  });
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
