import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", async () => ({
  prisma: (await import("@/lib/auth/__tests__/helpers/fake-tenant-db")).fakePrisma,
}));

import { GET } from "../route";
import { getServerSession } from "next-auth";
import {
  USERS,
  fakePrisma,
  seed,
  sessionFor,
} from "@/lib/auth/__tests__/helpers/fake-tenant-db";

/** A moment by the clock where the business is, in Sydney's summer. */
const at = (day: string, time = "00:00:00") => new Date(`${day}T${time}+11:00`);
const NOW = at("2026-11-15", "12:00:00");
const NOV = at("2026-11-05");
const FUTURE = at("2026-12-20");
const PAST = at("2026-10-01");

function invoice(
  id: string,
  userId: string,
  status: string,
  cents: number,
  when: Date,
  extra = {},
) {
  return {
    id,
    userId,
    status,
    totalIncGST: cents,
    amountPaid: status === "PAID" ? cents : 0,
    amountDue: 0,
    invoiceDate: when,
    dueDate: FUTURE,
    paidDate: null,
    workspaceId: null,
    customerName: "Mock Client",
    customerEmail: "client@example.test",
    clientId: null,
    createdAt: when,
    ...extra,
  };
}

/** Each invoice's money, in one payment on the day it was paid. */
const paymentsFor = (invoices: ReturnType<typeof invoice>[]) =>
  invoices.flatMap(({ id, amountPaid, paidDate }) =>
    paidDate ? [{ id: `pay-${id}`, invoiceId: id, amount: amountPaid, paymentDate: paidDate }] : [],
  );

const INVOICES = [
  invoice("i1", "admin-a", "PAID", 100000, NOV, { paidDate: NOV }),
  invoice("i2", "manager-a", "SENT", 20000, NOV, { amountDue: 20000, dueDate: PAST }),
  invoice("i3", "tech-a", "PAID", 3000, NOV, { paidDate: NOV }),
  invoice("i4", "tech-a", "DRAFT", 500, NOV),
  invoice("i5", "admin-a", "CANCELLED", 7000, NOV),
  invoice("i6", "admin-a", "VIEWED", 40000, at("2026-10-12"), { amountDue: 40000 }),
  // Each side of a month boundary where the business is
  invoice("i7", "manager-a", "PAID", 11, at("2026-11-01"), { paidDate: PAST }),
  invoice("i8", "manager-a", "PAID", 22, at("2026-10-31", "23:59:59"), { paidDate: PAST }),
  // Oldest bucket is partial: twelve months back to the day
  invoice("i9", "admin-a", "PAID", 1111, at("2025-11-20"), { paidDate: PAST }),
  invoice("i10", "admin-a", "PAID", 9999, at("2025-11-10"), { paidDate: PAST }),
  invoice("b1", "admin-b", "PAID", 900000, NOV, { paidDate: NOV }),
];

async function analyticsFor(userId: string) {
  (getServerSession as ReturnType<typeof vi.fn>).mockResolvedValue(
    sessionFor(userId),
  );
  const res = await GET(new Request("http://localhost/api/invoices/analytics") as never);
  expect(res.status).toBe(200);
  return res.json();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  seed({ user: USERS, invoice: INVOICES, invoicePayment: paymentsFor(INVOICES) });
});
afterEach(() => vi.useRealTimers());

describe("GET /api/invoices/analytics organisation reach (RA-8146)", () => {
  const ORG_A_STATS = {
    totalRevenue: 100000 + 20000 + 3000 + 40000 + 11 + 22 + 1111 + 9999,
    outstanding: 60000,
    overdue: 20000,
    paidThisMonth: 103000,
    draftTotal: 500,
  };

  it.each(["admin-a", "manager-a"])(
    "gives %s the organisation's money",
    async (userId) => {
      const body = await analyticsFor(userId);
      expect(body.stats).toEqual(ORG_A_STATS);
      expect(body.statusCounts).toEqual({
        PAID: 6,
        SENT: 1,
        DRAFT: 1,
        CANCELLED: 1,
        VIEWED: 1,
      });
    },
  );

  it("counts money received on the last day of the month, all of that day and no later", async () => {
    vi.setSystemTime(at("2026-11-30", "23:30:00"));
    const paid = (id: string, paidDate: Date) => invoice(id, "admin-a", "PAID", 5000, NOV, { paidDate });
    const invoices = [
      paid("p1", at("2026-11-30", "00:00:00")),
      paid("p2", at("2026-11-30", "23:00:00")),
      paid("p3", at("2026-12-01", "00:00:00")),
    ];
    seed({ user: USERS, invoice: invoices, invoicePayment: paymentsFor(invoices) });
    expect((await analyticsFor("admin-a")).stats.paidThisMonth).toBe(10000);
  });

  // RA-8494: invoice analytics are money in their entirety; a technician is
  // refused, even for invoices they created (D-023 amendment RA-8494).
  it("refuses a technician, with no money in the answer", async () => {
    (getServerSession as ReturnType<typeof vi.fn>).mockResolvedValue(
      sessionFor("tech-a"),
    );
    const res = await GET(new Request("http://localhost/api/invoices/analytics") as never);
    expect(res.status).toBe(403);
    const text = await res.text();
    expect(text).not.toContain("3000");
    expect(text).not.toContain("500");
  });

  it("gives another organisation only its own money", async () => {
    const body = await analyticsFor("admin-b");
    expect(body.stats.totalRevenue).toBe(900000);
    expect(body.statusCounts).toEqual({ PAID: 1 });
  });

  it("buckets monthly revenue by month under the organisation", async () => {
    const body = await analyticsFor("manager-a");
    expect(body.monthlyRevenue).toEqual([
      { month: "2026-11", revenue: 100000 + 20000 + 3000 + 11, count: 4 },
      { month: "2026-10", revenue: 40000 + 22, count: 2 },
      { month: "2025-11", revenue: 1111, count: 1 },
    ]);
  });

  it("keeps monthly revenue exact, on one connection, without hand-written SQL", async () => {
    await analyticsFor("admin-a");
    expect(fakePrisma.$queryRaw).not.toHaveBeenCalled();
    expect(fakePrisma.$transaction).toHaveBeenCalledTimes(1);
    const [, options] = (fakePrisma.$transaction as ReturnType<typeof vi.fn>).mock.calls[0];
    // Read Committed gives each aggregate its own snapshot, so an invoice moved
    // between two of them could land in both months or neither.
    expect(options).toMatchObject({ isolationLevel: "RepeatableRead" });
  });
});

it("counts a payment received on the last day of the month, and not one from the next", async () => {
  const lastDay = at("2026-11-30", "14:00:00");
  vi.setSystemTime(lastDay);
  const invoices = [
    invoice("last", "admin-a", "PAID", 800, NOV, { paidDate: lastDay }),
    invoice("next", "admin-a", "PAID", 50, NOV, { paidDate: at("2026-12-01") }),
  ];
  seed({ user: USERS, invoice: invoices, invoicePayment: paymentsFor(invoices) });
  expect((await analyticsFor("admin-a")).stats.paidThisMonth).toBe(800);
});

it("puts an invoice dated the first of a month in that month, and owes nothing on the day it is due", async () => {
  const now = at("2026-12-01", "08:00:00");
  vi.setSystemTime(now);
  // As a day is kept: its first moment in UTC.
  const day = (d: string) => new Date(`${d}T00:00:00Z`);
  seed({
    user: USERS,
    invoice: [
      invoice("first", "admin-a", "SENT", 500, day("2026-12-01"), { amountDue: 500, dueDate: day("2026-12-01") }),
      invoice("last", "admin-a", "SENT", 70, day("2026-11-30"), { amountDue: 70, dueDate: day("2026-11-30") }),
    ],
    invoicePayment: [],
  });
  const body = await analyticsFor("admin-a");
  expect(body.monthlyRevenue).toEqual([
    { month: "2026-12", revenue: 500, count: 1 },
    { month: "2026-11", revenue: 70, count: 1 },
  ]);
  expect(body.stats.overdue).toBe(70);
});

it("counts each part payment in the month it came, and none of a refunded invoice", async () => {
  const invoices = [
    invoice("parts", "admin-a", "PAID", 900, NOV, { paidDate: NOV }),
    invoice("half", "admin-a", "PARTIALLY_PAID", 1000, NOV),
    invoice("back", "admin-a", "REFUNDED", 70, NOV),
  ];
  const pay = (id: string, invoiceId: string, amount: number, paymentDate: Date) => ({ id, invoiceId, amount, paymentDate });
  seed({
    user: USERS,
    invoice: invoices,
    invoicePayment: [
      pay("1", "parts", 600, PAST),
      pay("2", "parts", 300, NOV),
      pay("3", "half", 40, NOV),
      pay("4", "back", 70, NOV),
    ],
  });
  expect((await analyticsFor("admin-a")).stats.paidThisMonth).toBe(340);
});

it("reads every figure at one moment", async () => {
  // Any read outside the transaction would see the invoice as it is later.
  (fakePrisma.$transaction as ReturnType<typeof vi.fn>).mockImplementationOnce(
    async (work: (tx: unknown) => unknown) => {
      const before = fakePrisma.invoice;
      const answer = work({ invoice: before, invoicePayment: fakePrisma.invoicePayment });
      fakePrisma.invoice = { aggregate: () => { throw new Error("outside"); }, groupBy: () => { throw new Error("outside"); } };
      return Promise.resolve(answer).finally(() => (fakePrisma.invoice = before));
    },
  );
  expect((await analyticsFor("admin-a")).monthlyRevenue).toHaveLength(3);
});

it("adds up one currency, says which others it left out, and owes nobody a negative", async () => {
  seed({
    user: USERS,
    invoice: [
      invoice("aud", "admin-a", "SENT", 11000, NOV, { amountDue: 11000, customerName: "A", customerEmail: "a@x.test", dueDate: PAST }),
      invoice("nzd", "admin-a", "SENT", 500, NOV, { amountDue: 500, currency: "NZD", customerName: "N", customerEmail: "n@x.test" }),
      invoice("less", "admin-a", "SENT", -3000, NOV, { amountDue: -3000, customerName: "A", customerEmail: "a@x.test", dueDate: PAST }),
    ],
    invoicePayment: [],
  });
  const body = await analyticsFor("admin-a");
  expect(body).toMatchObject({ currency: "AUD", otherCurrencies: ["NZD"] });
  expect(body.stats).toMatchObject({ totalRevenue: 8000, outstanding: 11000, overdue: 11000 });
  expect(body.monthlyRevenue).toEqual([{ month: "2026-11", revenue: 8000, count: 2 }]);
  expect(body.topClients).toEqual([{ name: "A", totalInvoiced: 8000, invoiceCount: 2, outstanding: 11000 }]);
});

it("tells customers of one name apart, and keeps one of two names together", async () => {
  const of = (id: string, customerName: string, customerEmail: string, cents: number, when: Date, clientId: string | null = null) =>
    invoice(id, "admin-a", "SENT", cents, when, { amountDue: cents, customerName, customerEmail, clientId });
  seed({
    user: USERS,
    invoice: [
      of("1", "John Smith", "john.a@x.test", 500, NOV),
      of("2", "John Smith", "john.b@x.test", 400, NOV),
      of("3", "Mock Pty", "office@mock.test", 100, PAST, "c1"),
      of("4", "Mock Pty Ltd", "accounts@mock.test", 100, NOV, "c1"),
      of("5", "Mock", "Office@mock.test", 100, PAST),
    ],
    invoicePayment: [],
  });
  expect((await analyticsFor("admin-a")).topClients).toEqual([
    { name: "John Smith", totalInvoiced: 500, invoiceCount: 1, outstanding: 500 },
    { name: "John Smith", totalInvoiced: 400, invoiceCount: 1, outstanding: 400 },
    { name: "Mock Pty Ltd", totalInvoiced: 300, invoiceCount: 3, outstanding: 300 },
  ]);
});
