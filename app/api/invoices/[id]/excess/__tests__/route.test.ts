/**
 * Insurance excess split route (gap 4). The owner boundary is proven against an
 * in-memory store whose lookups honour `userId`, the way the row lock and the
 * Prisma reads do in production.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { closeStaleCheckouts, ownRecords } = vi.hoisted(() => ({
  closeStaleCheckouts: vi.fn(async (_id: string) => {}),
  ownRecords: vi.fn(async (userId: string): Promise<Record<string, unknown>> => ({ userId })),
}));
vi.mock("@/lib/auth/own-records", () => ({ ownRecords }));
vi.mock("@/lib/invoices/checkout-session", () => ({ closeStaleCheckouts }));
vi.mock("@/lib/auth/redact-money");
vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertFinancialWriter: vi.fn(async () => ({ ok: true, value: { id: "u_1", role: "ADMIN" } })),
}));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: async (req: NextRequest, _s: string, h: (raw: string) => Promise<Response>) =>
    h(await req.text()),
}));

type Row = Record<string, any>;
const store = vi.hoisted(() => ({
  invoices: new Map<string, Row>(),
  lines: [] as Row[],
  created: [] as Row[],
  audits: [] as Row[],
}));

vi.mock("@/lib/invoices/lock-invoice-for-mutation", async () => {
  class InvoiceNotMutableError extends Error {
    constructor(readonly mutation: string, readonly status: string | null) {
      super("not mutable");
    }
  }
  return {
    InvoiceNotMutableError,
    lockInvoiceForMutation: async (_tx: unknown, a: { id: string; userId: string }) => {
      const row = store.invoices.get(a.id);
      if (!row || row.userId !== a.userId) throw new InvoiceNotMutableError("edit", null);
      if (row.status !== "DRAFT") throw new InvoiceNotMutableError("edit", row.status);
      return { status: row.status };
    },
  };
});

function view(row: Row) {
  return {
    ...row,
    lineItems: store.lines.filter((l) => l.invoiceId === row.id),
    excessInvoice:
      [...store.invoices.values()].find((r) => r.excessParentInvoiceId === row.id) ?? null,
  };
}
function findFirst({ where }: { where: { id: string; userId?: string } }) {
  const row = store.invoices.get(where.id);
  if (!row) return null;
  if (where.userId !== undefined && row.userId !== where.userId) return null;
  return view(row);
}

vi.mock("@/lib/prisma", () => {
  const tx = {
    invoice: {
      findFirst: vi.fn(async (a: any) => findFirst(a)),
      create: vi.fn(async ({ data }: any) => {
        const { lineItems, ...rest } = data;
        const row = { id: `inv_new_${store.created.length + 1}`, ...rest };
        store.invoices.set(row.id, row);
        store.created.push(row);
        for (const l of lineItems.create) store.lines.push({ ...l, invoiceId: row.id });
        return row;
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const row = store.invoices.get(where.id)!;
        if (row.userId !== where.userId) throw new Error("not found");
        Object.assign(row, data);
        return row;
      }),
      delete: vi.fn(async ({ where }: any) => {
        store.invoices.delete(where.id);
        store.lines = store.lines.filter((l) => l.invoiceId !== where.id);
      }),
    },
    invoiceLineItem: {
      createMany: vi.fn(async ({ data }: any) => {
        for (const l of data) store.lines.push({ id: `line_${store.lines.length + 1}`, ...l });
      }),
      deleteMany: vi.fn(async ({ where }: any) => {
        store.lines = store.lines.filter((l) => !where.id.in.includes(l.id));
      }),
    },
    invoiceSequence: { upsert: vi.fn(async () => ({ prefix: "RA", lastNumber: 7 })) },
    invoiceAuditLog: { create: vi.fn(async ({ data }: any) => store.audits.push(data)) },
  };
  return {
    prisma: {
      invoice: { findFirst: tx.invoice.findFirst },
      $transaction: async (cb: (t: typeof tx) => unknown) => cb(tx),
    },
  };
});

import { getServerSession } from "next-auth";
import { DELETE, GET, POST } from "../route";

const session = getServerSession as unknown as ReturnType<typeof vi.fn>;
const params = (id = "inv_1") => ({ params: Promise.resolve({ id }) });
const post = (body: unknown, id = "inv_1") =>
  POST(
    new NextRequest(`http://localhost/api/invoices/${id}/excess`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
    params(id),
  );
const good = { excessAmount: 500, homeowner: { name: "Sam Homeowner", email: "sam@example.com" } };

function seed(owner = "u_1", status = "DRAFT", clientKind: string | null = "INSURER") {
  store.invoices.clear();
  store.lines = [];
  store.created = [];
  store.audits = [];
  store.invoices.set("inv_1", {
    id: "inv_1",
    userId: owner,
    status,
    invoiceNumber: "RA-2026-0001",
    currency: "AUD",
    totalIncGST: 330_000,
    subtotalExGST: 300_000,
    gstAmount: 30_000,
    amountPaid: 0,
    amountDue: 330_000,
    discountAmount: 0,
    discountPercentage: null,
    shippingAmount: 0,
    dueDate: new Date("2027-01-15"),
    reportId: "rep_1",
    clientId: "cli_1",
    workspaceId: "ws_1",
    excessParentInvoiceId: null,
    payerRole: null,
    client: { clientKind },
  });
  store.lines.push(
    { id: "l1", invoiceId: "inv_1", description: "Drying", category: "Labour", quantity: 1, unitPrice: 200_000, gstRate: 10, sortOrder: 0 },
    { id: "l2", invoiceId: "inv_1", description: "Equipment", category: "Equipment", quantity: 1, unitPrice: 100_000, gstRate: 10, sortOrder: 1 },
  );
}

beforeEach(() => {
  closeStaleCheckouts.mockReset();
  ownRecords.mockReset();
  ownRecords.mockImplementation(async (userId) => ({ userId }));
  session.mockResolvedValue({ user: { id: "u_1" } });
  seed();
});

describe("POST /api/invoices/[id]/excess", () => {
  it("creates the homeowner invoice for exactly the excess and drops the insurer invoice by the same", async () => {
    const res = await post(good);
    expect(res.status).toBe(201);
    const { data } = await res.json();
    expect(data.excess.totalIncGST).toBe(50_000);
    expect(data.excess.payerRole).toBe("HOMEOWNER");
    expect(data.excess.excessParentInvoiceId).toBe("inv_1");
    expect(data.excess.customerEmail).toBe("sam@example.com");
    expect(data.insurer.totalIncGST).toBe(330_000 - 50_000);
    expect(data.insurer.amountDue).toBe(280_000);
    expect(data.insurer.payerRole).toBe("INSURER");
    // Both on the job.
    expect(store.created[0].reportId).toBe("rep_1");
    expect(store.audits.map((a) => a.action)).toEqual(["excess_split", "excess_split"]);
  });

  it("refuses another owner's invoice and writes nothing", async () => {
    seed("u_other");
    const res = await post(good);
    expect(res.status).toBe(404);
    expect(store.created).toHaveLength(0);
    expect(store.lines.filter((l) => l.invoiceId === "inv_1")).toHaveLength(2);
    expect(store.invoices.get("inv_1")!.totalIncGST).toBe(330_000);
  });

  it("is only an option: refused unless the client is set up as an insurer", async () => {
    for (const type of ["PRIVATE", "COMMERCIAL", "OTHER", null]) {
      seed("u_1", "DRAFT", type);
      const res = await post(good);
      expect(res.status).toBe(409);
      expect(store.created).toHaveLength(0);
      expect(store.invoices.get("inv_1")!.totalIncGST).toBe(330_000);
    }
  });

  it("refuses a sent invoice", async () => {
    seed("u_1", "SENT");
    const res = await post(good);
    expect(res.status).toBe(409);
    expect(store.created).toHaveLength(0);
  });

  it("refuses a second split of the same invoice", async () => {
    expect((await post(good)).status).toBe(201);
    const again = await post(good);
    expect(again.status).toBe(409);
    expect(store.created).toHaveLength(1);
  });

  it("refuses an excess not below the invoice total, and a missing email", async () => {
    expect((await post({ ...good, excessAmount: 3300 })).status).toBe(400);
    expect((await post({ ...good, homeowner: { name: "A", email: "nope" } })).status).toBe(400);
    expect(store.created).toHaveLength(0);
  });

  it("refuses while the invoice carries a discount", async () => {
    store.invoices.get("inv_1")!.discountAmount = 1000;
    expect((await post(good)).status).toBe(409);
  });
});

describe("GET and DELETE /api/invoices/[id]/excess", () => {
  it("offers the split only on an insurer-client invoice", async () => {
    const offered = await (await GET(new NextRequest("http://localhost/x"), params("inv_1"))).json();
    expect(offered.data.available).toBe(true);
    seed("u_1", "DRAFT", "PRIVATE");
    const notOffered = await (await GET(new NextRequest("http://localhost/x"), params("inv_1"))).json();
    expect(notOffered.data.available).toBe(false);
  });

  it("returns the pair from either side, and not to another owner", async () => {
    await post(good);
    const fromInsurer = await (await GET(new NextRequest("http://localhost/x"), params("inv_1"))).json();
    expect(fromInsurer.data.excess.id).toBe("inv_new_1");
    const fromExcess = await (await GET(new NextRequest("http://localhost/x"), params("inv_new_1"))).json();
    expect(fromExcess.data.insurer.id).toBe("inv_1");

    session.mockResolvedValue({ user: { id: "u_other" } });
    const other = await GET(new NextRequest("http://localhost/x"), params("inv_1"));
    expect(other.status).toBe(404);
  });

  it("undo removes the excess invoice and restores the insurer total", async () => {
    await post(good);
    const res = await DELETE(new NextRequest("http://localhost/x", { method: "DELETE" }), params("inv_1"));
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.insurer.totalIncGST).toBe(330_000);
    expect(data.insurer.payerRole).toBeNull();
    expect(store.invoices.has("inv_new_1")).toBe(false);
    expect(store.lines.filter((l) => l.invoiceId === "inv_1")).toHaveLength(2);
  });

  it("closes the payment pages whose amount changed, and the removed invoice's before it goes", async () => {
    await post(good);
    expect(closeStaleCheckouts.mock.calls).toEqual([["inv_1"]]);

    closeStaleCheckouts.mockReset();
    const excessThere: boolean[] = [];
    closeStaleCheckouts.mockImplementation(async () => {
      excessThere.push(store.invoices.has("inv_new_1"));
    });
    await DELETE(new NextRequest("http://localhost/x", { method: "DELETE" }), params("inv_1"));
    expect(closeStaleCheckouts.mock.calls).toEqual([["inv_new_1"], ["inv_1"]]);
    expect(excessThere).toEqual([true, false]);
  });

  it("a former team member cannot read, split or undo an invoice they made for the business", async () => {
    // What ownRecords answers for an invoice made while they belonged: no row.
    const former = () => ownRecords.mockImplementation(async () => ({ userId: "u_left" }));
    former();
    expect((await GET(new NextRequest("http://localhost/x"), params("inv_1"))).status).toBe(404);
    expect((await post(good)).status).toBe(404);
    expect(store.created).toHaveLength(0);

    ownRecords.mockImplementation(async (userId) => ({ userId }));
    await post(good);
    former();
    const res = await DELETE(new NextRequest("http://localhost/x", { method: "DELETE" }), params("inv_1"));
    expect(res.status).toBe(404);
    expect(store.invoices.has("inv_new_1")).toBe(true);
  });

  it("another owner cannot undo the split", async () => {
    await post(good);
    session.mockResolvedValue({ user: { id: "u_other" } });
    const res = await DELETE(new NextRequest("http://localhost/x", { method: "DELETE" }), params("inv_1"));
    expect(res.status).toBe(404);
    expect(store.invoices.has("inv_new_1")).toBe(true);
  });
});
