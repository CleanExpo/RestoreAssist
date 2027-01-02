/**
 * RA-8446 — POST /api/invoices/[id]/sync takes readiness from the owner.
 *
 * selectOAuthIntegration({ requireReady: true }) asks getOAuthReadiness. The
 * route used to re-check status === CONNECTED and a lapsed tokenExpiresAt after
 * that, so it refused a SYNCING row the owner calls ready and a row whose
 * access token the provider sync would refresh.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const integrationFindMany = vi.fn();
const integrationFindFirst = vi.fn();
const integrationUpdate = vi.fn();
const invoiceFindUnique = vi.fn();
const syncInvoiceToXero = vi.fn();
const invoiceClaim = vi.fn();
const auditCreate = vi.fn();
const syncLogCreate = vi.fn();
const history = vi.hoisted(() => ({ idThere: vi.fn(), triedSince: vi.fn(), noteStoppedTry: vi.fn() }));
// Their own tests, on a real database: lib/invoices/__tests__/sync-history.test.ts.
vi.mock("@/lib/invoices/sync-history", () => history);

vi.mock("next-auth", () => ({ getServerSession: vi.fn(async () => ({ user: { id: "owner" } })) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/idempotency", () => ({
  neverReplayed: (response: Response) => {
    response.headers.set("x-never-replayed", "true");
    return response;
  },
  withIdempotency: (req: NextRequest, _id: unknown, fn: (raw: string) => unknown) => req.text().then(fn),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    integration: {
      findMany: (...a: unknown[]) => integrationFindMany(...a),
      findFirst: (...a: unknown[]) => integrationFindFirst(...a),
      updateMany: (...a: unknown[]) => integrationUpdate(...a),
    },
    invoice: {
      findUnique: (...a: unknown[]) => invoiceFindUnique(...a),
      updateMany: (...a: unknown[]) => invoiceClaim(...a),
    },
    invoiceAuditLog: {
      create: (...a: unknown[]) => auditCreate(...a),
    },
    integrationSyncLog: { create: (...a: unknown[]) => syncLogCreate(...a) },
    // Another client, so a write that leaves the transaction is seen.
    $transaction: async (run: (tx: unknown) => unknown) =>
      run({
        invoice: { updateMany: (...a: unknown[]) => invoiceClaim(...a, "in the transaction") },
        invoiceAuditLog: { create: (...a: unknown[]) => auditCreate(...a, "in the transaction") },
      }),
    // D-030: the route asks checkIntegrationAccess before pushing. The caller
    // here owns a paying business, so readiness alone decides, as before.
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => ({
        id: where.id, role: "ADMIN", organization: null,
        subscriptionStatus: "ACTIVE", subscriptionPlan: null,
        subscriptionEndsAt: null, trialEndsAt: null, lifetimeAccess: false,
      }),
    },
  },
}));
vi.mock("@/lib/integrations/xero", () => ({ syncInvoiceToXero: (...a: unknown[]) => syncInvoiceToXero(...a) }));
vi.mock("@/lib/integrations/quickbooks", () => ({ syncInvoiceToQuickBooks: vi.fn() }));
vi.mock("@/lib/integrations/myob", () => ({ syncInvoiceToMYOB: vi.fn() }));
// RA-8494: the caller here is an owner; the money gate is the shared double, and
// the last test below proves the route still honours it for a technician.
vi.mock("@/lib/auth/redact-money");

import { externalTotalProblem } from "@/lib/integrations/external-total";
import { numberTaken, SyncUnknownError } from "@/lib/integrations/sync-error";
import { SENDING_MS } from "@/lib/invoices/sending";
import { POST } from "../route";
import { POST as retry } from "../../retry-sync/route";
import { assertMoneyViewer } from "@/lib/auth/redact-money";

function request() {
  return new NextRequest("http://localhost/api/invoices/inv-1/sync", {
    method: "POST",
    body: JSON.stringify({ provider: "xero" }),
  });
}
const saved = (over = {}) => ({
  id: "inv-1", status: "SENT", currency: "AUD", workspaceId: null, lineItems: [{ gstRate: 10 }],
  totalIncGST: 11000, amountDue: 11000, externalInvoiceId: null, externalSyncProvider: null, externalSyncStatus: null,
  ...over,
});
const params = { params: Promise.resolve({ id: "inv-1" }) };
const xero = { id: "xero-1", userId: "owner", workspaceId: null, provider: "XERO", name: "Xero", icon: null, config: null, realmId: null, companyId: null };

beforeEach(() => {
  vi.clearAllMocks();
  invoiceFindUnique.mockResolvedValue(saved());
  auditCreate.mockResolvedValue({});
  syncLogCreate.mockResolvedValue({});
  invoiceClaim.mockResolvedValue({ count: 1 });
  history.idThere.mockImplementation(async (_provider, _company, { externalInvoiceId, externalSyncProvider }) =>
    externalSyncProvider === "XERO" ? externalInvoiceId : null);
  history.triedSince.mockResolvedValue(null);
  integrationUpdate.mockResolvedValue({});
  integrationFindFirst.mockResolvedValue({ id: "xero-1" });
  syncInvoiceToXero.mockResolvedValue({ invoiceId: "xero-inv-1", total: 110, balance: 110, currency: "AUD" });
});

describe("POST /api/invoices/[id]/sync — readiness owner decides", () => {
  it("syncs a ready row whose access token has lapsed (the provider sync refreshes it)", async () => {
    integrationFindMany.mockResolvedValue([{ ...xero, status: "CONNECTED", tenantId: "org", tokenExpiresAt: new Date("2020-01-01") }]);
    const res = await POST(request(), params);
    expect(res.status).toBe(200);
    expect(syncInvoiceToXero).toHaveBeenCalledOnce();
  });

  it("syncs a SYNCING row the owner calls ready", async () => {
    integrationFindMany.mockResolvedValue([{ ...xero, status: "SYNCING", tenantId: "org", tokenExpiresAt: null }]);
    const res = await POST(request(), params);
    expect(res.status).toBe(200);
    expect(syncInvoiceToXero).toHaveBeenCalledOnce();
  });

  it("refuses a CONNECTED row with no organisation as not connected", async () => {
    integrationFindMany.mockResolvedValue([{ ...xero, status: "CONNECTED", tenantId: null, tokenExpiresAt: new Date("2099-01-01") }]);
    const res = await POST(request(), params);
    expect(res.status).toBe(400);
    expect(syncInvoiceToXero).not.toHaveBeenCalled();
  });

  it("returns 404 when there is no Xero connection at all", async () => {
    integrationFindMany.mockResolvedValue([]);
    const res = await POST(request(), params);
    expect(res.status).toBe(404);
    expect(syncInvoiceToXero).not.toHaveBeenCalled();
  });

  it("refuses a caller who may not see money (technician) before any sync", async () => {
    vi.mocked(assertMoneyViewer).mockResolvedValueOnce({
      ok: false,
      status: 403,
      reason: "Forbidden",
    });
    integrationFindMany.mockResolvedValue([{ ...xero, status: "CONNECTED", tenantId: "org", tokenExpiresAt: new Date("2099-01-01") }]);
    const res = await POST(request(), params);
    expect(res.status).toBe(403);
    expect(syncInvoiceToXero).not.toHaveBeenCalled();
    expect(integrationFindMany).not.toHaveBeenCalled();
  });
});

describe("POST /api/invoices/[id]/sync — the total that comes back", () => {
  it("does not say synced when it differs, and keeps which invoice it is there", async () => {
    integrationFindMany.mockResolvedValue([{ ...xero, status: "CONNECTED", tenantId: "org", tokenExpiresAt: null }]);
    invoiceFindUnique.mockResolvedValue({ id: "inv-1", status: "SENT", currency: "AUD", workspaceId: null, totalIncGST: 11000, lineItems: [{}] });
    syncInvoiceToXero.mockResolvedValue({ invoiceId: "xero-inv-1", total: 121, currency: "AUD" });
    const res = await POST(request(), params);
    expect(res.status).toBe(502);
    expect((await res.json()).error.message).toMatch(/\$121\.00 and here it is \$110\.00/);
    expect(invoiceClaim.mock.calls.at(-1)![0].data).toMatchObject({
      externalInvoiceId: "xero-inv-1",
      externalSyncStatus: "FAILED",
    });
  });
});

describe("POST /api/invoices/[id]/sync — one invoice in each system", () => {
  beforeEach(() => {
    integrationFindMany.mockResolvedValue([{ ...xero, status: "CONNECTED", tenantId: "org", tokenExpiresAt: null }]);
  });
  const sent = () => syncInvoiceToXero.mock.calls.at(-1)![0];

  it("sends nothing while another sync of it is running", async () => {
    invoiceClaim.mockResolvedValue({ count: 0 });
    expect((await POST(request(), params)).status).toBe(409);
    expect(syncInvoiceToXero).not.toHaveBeenCalled();
    // Only one that is not running, or has stopped, can be claimed.
    expect(invoiceClaim.mock.calls[0][0].where.OR).toContainEqual({ externalSyncStatus: { not: "PENDING" } });
  });

  it("leaves it in the system it was in when moving it to another fails", async () => {
    invoiceFindUnique.mockResolvedValue(saved({ externalInvoiceId: "myob-7", externalSyncProvider: "MYOB", externalSyncStatus: "SYNCED" }));
    syncInvoiceToXero.mockRejectedValue(new Error("no answer"));
    expect((await POST(request(), params)).status).toBe(500);
    expect(sent().externalInvoiceId).toBeNull();
    for (const [{ data }] of invoiceClaim.mock.calls) {
      expect(data).not.toHaveProperty("externalSyncProvider");
    }
  });

  it("goes back to the invoice it made there before", async () => {
    invoiceFindUnique.mockResolvedValue(saved({ externalInvoiceId: "myob-7", externalSyncProvider: "MYOB", externalSyncStatus: "SYNCED" }));
    history.idThere.mockResolvedValue("xero-inv-1");
    expect((await POST(request(), params)).status).toBe(200);
    expect(history.idThere).toHaveBeenCalledWith("XERO", "org", expect.objectContaining({ id: "inv-1", externalInvoiceId: "myob-7" }));
    expect(sent()).toMatchObject({ externalInvoiceId: "xero-inv-1", externalSyncProvider: "XERO", mayBeThere: false });
    expect(invoiceClaim.mock.calls.at(-1)![0].data).toMatchObject({
      externalInvoiceId: "xero-inv-1", externalSyncProvider: "XERO", externalSyncStatus: "SYNCED",
    });
  });

  it("says when a try before may have made one, and not otherwise", async () => {
    const since = new Date("2026-12-30T01:00:00Z");
    invoiceFindUnique.mockResolvedValue(saved({ externalSyncStatus: "PENDING" }));
    history.triedSince.mockResolvedValue(since);
    await POST(request(), params);
    expect(history.noteStoppedTry).toHaveBeenCalledWith("inv-1", "owner");
    expect(sent()).toMatchObject({ mayBeThere: true, triedSince: since });
    history.triedSince.mockResolvedValue(null);
    invoiceFindUnique.mockResolvedValue(saved({ externalSyncStatus: "FAILED" }));
    await POST(request(), params);
    expect(sent()).toMatchObject({ mayBeThere: false, triedSince: null });
    expect(history.noteStoppedTry).toHaveBeenCalledOnce();
  });

  it("says what is owing there only when it differs", async () => {
    invoiceFindUnique.mockResolvedValue(saved({ status: "PARTIALLY_PAID", amountDue: 8000 }));
    syncInvoiceToXero.mockResolvedValue({ invoiceId: "xero-inv-1", currency: "AUD", total: 110, balance: 110 });
    const { warning } = await (await POST(request(), params)).json();
    expect(warning).toMatch(/\$110\.00 is still owing\. Here it is \$80\.00/);
    expect(warning).toMatch(/same reference/);
    // The payment is there already, so there is nothing to add.
    syncInvoiceToXero.mockResolvedValue({ invoiceId: "xero-inv-1", currency: "AUD", total: 110, balance: 80 });
    expect(await (await POST(request(), params)).json()).not.toHaveProperty("warning");
  });

  it("compares with what is owing once it has finished", async () => {
    invoiceFindUnique.mockResolvedValueOnce(saved()).mockResolvedValueOnce(saved({ amountDue: 6000 }));
    syncInvoiceToXero.mockResolvedValue({ invoiceId: "xero-inv-1", currency: "AUD", total: 110, balance: 110 });
    expect((await (await POST(request(), params)).json()).warning).toMatch(/Here it is \$60\.00/);
  });

  it.each([undefined, "", true, "n/a", Number.NaN, 0.004])("says so when what is owing there can't be read (%s)", async (balance) => {
    syncInvoiceToXero.mockResolvedValue({ invoiceId: "xero-inv-1", currency: "AUD", total: 110, balance });
    expect((await (await POST(request(), params)).json()).warning).toMatch(/couldn't be read/);
  });

  it("claims the version it read, and only saves for its own claim", async () => {
    invoiceFindUnique.mockResolvedValue(saved({ externalSyncRetryCount: 4 }));
    await POST(request(), params);
    const [claim, finish] = invoiceClaim.mock.calls.map(([call]) => call);
    expect(claim.where.externalSyncRetryCount).toBe(4);
    expect(claim.data.externalSyncRetryCount).toBe(5);
    expect(finish.where).toMatchObject({ externalSyncStatus: "PENDING", externalSyncRetryCount: 5 });

    invoiceClaim.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    expect((await POST(request(), params)).status).toBe(409);
  });

  it("takes only one that has stopped, and none whose email is still going", async () => {
    await POST(request(), params);
    const { where } = invoiceClaim.mock.calls[0][0];
    const stopped = where.OR.find((one: { updatedAt?: object }) => one.updatedAt).updatedAt;
    expect(Object.keys(stopped)).toEqual(["lt"]);
    expect(Date.now() - stopped.lt.getTime()).toBeGreaterThanOrEqual(5 * 60_000);
    expect(where.emails.none).toMatchObject({ emailType: "SENT", resendEmailId: null });
    // As long as the sender itself waits, and no longer.
    const waited = Date.now() - where.emails.none.sentAt.gt.getTime();
    expect(waited).toBeGreaterThanOrEqual(SENDING_MS);
    expect(waited).toBeLessThan(SENDING_MS + 60_000);
    expect([...where.status.notIn].sort()).toEqual(["CANCELLED", "DRAFT", "REFUNDED", "WRITTEN_OFF"]);
  });

  it("saves the link and the entry that finds it later together, or says that it is there", async () => {
    await POST(request(), params);
    const inside = (calls: unknown[][]) => calls.filter((call) => call[1] === "in the transaction").map(([call]) => (call as { data: object }).data);
    expect(inside(invoiceClaim.mock.calls)).toMatchObject([{ externalSyncStatus: "SYNCED" }]);
    expect(inside(auditCreate.mock.calls)).toMatchObject([{ action: "sync_completed" }]);

    auditCreate.mockReset();
    auditCreate.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("no room")).mockResolvedValue({});
    integrationUpdate.mockClear();
    const response = await POST(request(), params);
    expect(response.status).toBe(500);
    expect((await response.json()).error.message).toMatch(/is in Xero, but that could not be saved/);
    const { data } = invoiceClaim.mock.calls.at(-1)![0];
    expect(data.externalSyncStatus).toBe("FAILED");
    expect(data.externalSyncError).not.toMatch(/not sent/);
    // The next try looks for it, and the connection isn't blamed.
    expect(auditCreate.mock.calls.at(-1)![0].data.metadata.unknownSince).toEqual(expect.any(String));
    expect(integrationUpdate).not.toHaveBeenCalled();
  });

  it("stays synced when what is owing can't be read afterwards", async () => {
    invoiceFindUnique.mockResolvedValueOnce(saved()).mockRejectedValueOnce(new Error("busy"));
    const response = await POST(request(), params);
    expect(response.status).toBe(200);
    expect((await response.json()).warning).toMatch(/couldn't be compared/);
    expect(auditCreate.mock.calls.map(([{ data }]) => data.action)).toEqual(["sync_initiated", "sync_completed"]);
  });

  it("clears the connection's error only while it is for the same company, and leaves the hourly run's mark", async () => {
    await POST(request(), params);
    expect(integrationUpdate).toHaveBeenCalledWith({
      where: { id: "xero-1", tenantId: "org", realmId: null }, data: { syncError: null },
    });
  });

  it("refuses a currency it can't send before it claims the invoice", async () => {
    invoiceFindUnique.mockResolvedValue(saved({ currency: "USD" }));
    expect((await POST(request(), params)).status).toBe(400);
    expect(invoiceClaim).not.toHaveBeenCalled();
  });

  it("doesn't take an answer from Xero without a currency for agreement", async () => {
    syncInvoiceToXero.mockResolvedValue({ invoiceId: "xero-inv-1", total: 110, balance: 110 });
    expect((await POST(request(), params)).status).toBe(502);
  });

  it("stays synced when only the connection's history could not be saved", async () => {
    syncLogCreate.mockRejectedValue(new Error("no room"));
    integrationUpdate.mockRejectedValue(new Error("no room"));
    expect((await POST(request(), params)).status).toBe(200);
    expect(invoiceClaim.mock.calls.at(-1)![0].data.externalSyncStatus).toBe("SYNCED");
  });

  it("does not leave it syncing when its start could not be noted", async () => {
    auditCreate.mockRejectedValueOnce(new Error("no room"));
    expect((await POST(request(), params)).status).toBe(500);
    expect(syncInvoiceToXero).not.toHaveBeenCalled();
    expect(invoiceClaim.mock.calls.at(-1)![0].data.externalSyncStatus).toBe("FAILED");
  });

  it("keeps the good copy in the other system when the new one's total is wrong", async () => {
    invoiceFindUnique.mockResolvedValue(saved({ externalInvoiceId: "myob-7", externalSyncProvider: "MYOB", externalSyncStatus: "SYNCED" }));
    syncInvoiceToXero.mockResolvedValue({ invoiceId: "xero-inv-1", total: 121, currency: "AUD" });
    expect((await POST(request(), params)).status).toBe(502);
    const { data } = invoiceClaim.mock.calls.at(-1)![0];
    expect(data).not.toHaveProperty("externalInvoiceId");
    expect(data.externalSyncError).toMatch(/^Xero: .*still in MYOB/);
    expect(auditCreate.mock.calls.at(-1)![0].data.metadata).toMatchObject({ provider: "xero", externalInvoiceId: "xero-inv-1" });
  });

  it("doesn't say it was not sent when no answer came", async () => {
    invoiceFindUnique.mockResolvedValue(saved({ externalInvoiceId: "myob-7", externalSyncProvider: "MYOB", externalSyncStatus: "SYNCED" }));
    syncInvoiceToXero.mockRejectedValue(new SyncUnknownError("Xero"));
    expect((await (await POST(request(), params)).json()).error.message).toMatch(/may or may not be there/);
    const { externalSyncError } = invoiceClaim.mock.calls.at(-1)![0].data;
    expect(externalSyncError).toMatch(/may or may not be there.*still in MYOB/);
    expect(externalSyncError).not.toMatch(/not sent/);
  });

  it("gives the reason when it was refused, without blaming the connection", async () => {
    syncInvoiceToXero.mockRejectedValue(numberTaken("Xero", "RA-1"));
    const response = await POST(request(), params);
    expect(response.status).toBe(409);
    expect((await response.json()).error.message).toMatch(/another invoice numbered RA-1/);
    expect(invoiceClaim.mock.calls.at(-1)![0].data.externalSyncError).toMatch(/another invoice numbered RA-1/);
    expect(integrationUpdate).not.toHaveBeenCalled();
  });

  it("keeps no copy of the answer", async () => {
    expect((await POST(request(), params)).headers.get("x-never-replayed")).toBe("true");
  });
});

describe("an invoice with nothing left to collect", () => {
  beforeEach(() =>
    integrationFindMany.mockResolvedValue([{ ...xero, status: "CONNECTED", tenantId: "org", tokenExpiresAt: null }]),
  );

  it.each(["CANCELLED", "WRITTEN_OFF", "REFUNDED"])("isn't sent when it is %s", async (status) => {
    invoiceFindUnique.mockResolvedValue(saved({ status }));
    expect((await POST(request(), params)).status).toBe(400);
    expect(syncInvoiceToXero).not.toHaveBeenCalled();
  });

  it("isn't taken to be sent if it became one since it was read", async () => {
    await POST(request(), params);
    expect(JSON.stringify(invoiceClaim.mock.calls[0][0].where)).toContain("WRITTEN_OFF");
  });
});

it("trying again sends it now, and gives the answer", async () => {
  integrationFindMany.mockResolvedValue([{ ...xero, status: "CONNECTED", tenantId: "org", tokenExpiresAt: null }]);
  invoiceFindUnique.mockResolvedValue(saved({ externalSyncStatus: "FAILED", externalSyncProvider: "XERO" }));
  expect((await retry(request(), params)).status).toBe(200);
  expect(syncInvoiceToXero).toHaveBeenCalledOnce();
});

it("the total may be a cent out for each line with tax, and must be there to agree", () => {
  const invoice = { totalIncGST: 11000, lineItems: [{ gstRate: 10 }, { gstRate: 10 }] };
  expect(externalTotalProblem(invoice, { total: 110.02 })).toBeNull();
  expect(externalTotalProblem(invoice, { total: 109.97 })).toMatch(/here it is/);
  expect(externalTotalProblem(invoice, {})).toMatch(/couldn't be read/);
  const untaxed = { totalIncGST: 11000, lineItems: [{ gstRate: 0 }] };
  expect(externalTotalProblem(untaxed, { total: 110 })).toBeNull();
  expect(externalTotalProblem(untaxed, { total: 110.01 })).toMatch(/here it is/);
  expect(externalTotalProblem(untaxed, { total: true })).toMatch(/couldn't be read/);
  const aud = { ...untaxed, currency: "AUD" };
  expect(externalTotalProblem(aud, { total: 110, currency: "NZD" })).toMatch(/NZD there and AUD here/);
  expect(externalTotalProblem(aud, { total: 110, currency: "AUD" })).toBeNull();
  expect(externalTotalProblem(aud, { total: 110, currency: undefined })).toMatch(/couldn't be read/);
  for (const total of ["", " ", -1, Number.POSITIVE_INFINITY, "1e9x"]) {
    expect(externalTotalProblem({ ...untaxed, totalIncGST: 0 }, { total })).toMatch(/couldn't be read/);
  }
});
