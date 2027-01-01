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

const pushPaymentsToXero = vi.fn();
const closeLeftOpenCheckouts = vi.fn();
const processXeroWebhookBatch = vi.fn();
const getValidXeroAccessToken = vi.fn();
const integrationFindMany = vi.fn();
const invoiceFindMany = vi.fn();
const invoiceUpdate = vi.fn();
const invoicePaymentCreate = vi.fn();
let invoiceTotal = 0;
const cronJobRunFindFirst = vi.fn();
const cronJobRunCreate = vi.fn();
const cronJobRunUpdate = vi.fn();

vi.mock("@/lib/integrations/xero/payment-push", () => ({
  pushPaymentsToXero: (...a: unknown[]) => pushPaymentsToXero(...a),
}));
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
      findFirst: async () => ({ status: "SENT", amountPaid: 0, totalIncGST: invoiceTotal, currency: "AUD", userId: "user-1" }),
    },
    invoicePayment: {
      create: (...a: unknown[]) => invoicePaymentCreate(...a),
      findMany: async () => [],
      aggregate: async () => ({ _sum: { amount: null } }),
    },
    invoiceAuditLog: { create: async () => ({}) },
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
      json: async () => ({ Invoices: [{ InvoiceID: "xero-inv-1", AmountCredited: 0, ...invoice }] }),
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
  pushPaymentsToXero.mockResolvedValue({ sent: 0, failed: 0, skipped: 0 });
  invoicePaymentCreate.mockResolvedValue({ id: "payment-row" });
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

  it("polls invoices the client has viewed, not only sent ones", async () => {
    await GET(authorisedRequest());
    const status = invoiceFindMany.mock.calls[0][0].where.status;
    expect(status.in).toContain("VIEWED");
  });

  it("does not touch an invoice Xero still shows as unpaid", async () => {
    xeroReturns({ Status: "AUTHORISED", AmountPaid: 0, AmountDue: 500 });

    await GET(authorisedRequest());

    expect(invoiceUpdate).not.toHaveBeenCalled();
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
    xeroReturns({ Status: "PAID", AmountPaid: 10, AmountDue: 0 });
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

