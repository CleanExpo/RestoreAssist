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
const invoiceUpdate = vi.fn();
const syncInvoiceToXero = vi.fn();
const invoiceClaim = vi.fn();
let earlierSyncs: Array<{ metadata: unknown }> = [];

vi.mock("next-auth", () => ({ getServerSession: vi.fn(async () => ({ user: { id: "owner" } })) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: (req: NextRequest, _id: unknown, fn: (raw: string) => unknown) => req.text().then(fn),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    integration: {
      findMany: (...a: unknown[]) => integrationFindMany(...a),
      findFirst: (...a: unknown[]) => integrationFindFirst(...a),
      update: (...a: unknown[]) => integrationUpdate(...a),
    },
    invoice: {
      findUnique: (...a: unknown[]) => invoiceFindUnique(...a),
      update: (...a: unknown[]) => invoiceUpdate(...a),
      updateMany: (...a: unknown[]) => invoiceClaim(...a),
    },
    invoiceAuditLog: { create: async () => ({}), findMany: async () => earlierSyncs },
    integrationSyncLog: { create: async () => ({}) },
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
  invoiceUpdate.mockResolvedValue({});
  invoiceClaim.mockResolvedValue({ count: 1 });
  earlierSyncs = [];
  integrationUpdate.mockResolvedValue({});
  integrationFindFirst.mockResolvedValue({ id: "xero-1" });
  syncInvoiceToXero.mockResolvedValue({ invoiceId: "xero-inv-1", total: 110 });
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
    syncInvoiceToXero.mockResolvedValue({ invoiceId: "xero-inv-1", total: 121 });
    const res = await POST(request(), params);
    expect(res.status).toBe(502);
    expect((await res.json()).error.message).toMatch(/\$121\.00 and here it is \$110\.00/);
    expect(invoiceUpdate.mock.calls.at(-1)![0].data).toMatchObject({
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
    for (const [{ data }] of [...invoiceClaim.mock.calls, ...invoiceUpdate.mock.calls]) {
      expect(data).not.toHaveProperty("externalSyncProvider");
    }
  });

  it("goes back to the invoice it made there before", async () => {
    invoiceFindUnique.mockResolvedValue(saved({ externalInvoiceId: "myob-7", externalSyncProvider: "MYOB", externalSyncStatus: "SYNCED" }));
    earlierSyncs = [
      { metadata: { provider: "myob", externalInvoiceId: "myob-7" } },
      { metadata: { provider: "xero", externalInvoiceId: "xero-inv-1" } },
    ];
    expect((await POST(request(), params)).status).toBe(200);
    expect(sent()).toMatchObject({ externalInvoiceId: "xero-inv-1", externalSyncProvider: "XERO", mayBeThere: false });
    expect(invoiceUpdate.mock.calls.at(-1)![0].data).toMatchObject({
      externalInvoiceId: "xero-inv-1", externalSyncProvider: "XERO", externalSyncStatus: "SYNCED",
    });
  });

  it("says that a try before may have made one", async () => {
    invoiceFindUnique.mockResolvedValue(saved({ externalSyncStatus: "FAILED" }));
    await POST(request(), params);
    expect(sent().mayBeThere).toBe(true);
  });

  it("says when what was paid here isn't there", async () => {
    invoiceFindUnique.mockResolvedValue(saved({ status: "PARTIALLY_PAID", amountDue: 8000 }));
    expect((await (await POST(request(), params)).json()).warning).toMatch(/\$30\.00 already paid/);
    invoiceFindUnique.mockResolvedValue(saved());
    expect(await (await POST(request(), params)).json()).not.toHaveProperty("warning");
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
});

it("sends the days the invoice says, not the ones an older one's time falls on elsewhere", async () => {
  integrationFindMany.mockResolvedValue([{ ...xero, status: "CONNECTED", tenantId: "org", tokenExpiresAt: null }]);
  // 1 April where the business is, and still 31 March in UTC.
  invoiceFindUnique.mockResolvedValue(
    saved({ invoiceDate: new Date("2027-03-31T15:00:00Z"), dueDate: new Date("2027-04-30T00:00:00Z") }),
  );
  expect((await POST(request(), params)).status).toBe(200);
  const sent = JSON.stringify(syncInvoiceToXero.mock.calls[0]);
  expect(sent).toContain('"invoiceDate":"2027-04-01T00:00:00.000Z"');
  expect(sent).toContain('"dueDate":"2027-04-30T00:00:00.000Z"');
});
