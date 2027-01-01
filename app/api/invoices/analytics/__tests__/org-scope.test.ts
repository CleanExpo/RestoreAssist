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

const NOW = new Date(2026, 10, 15, 12);
const NOV = new Date(2026, 10, 5);
const FUTURE = new Date(2026, 11, 20);
const PAST = new Date(2026, 9, 1);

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
  invoice("i6", "admin-a", "VIEWED", 40000, new Date(2026, 9, 12), { amountDue: 40000 }),
  // Each side of a month boundary, in local time
  invoice("i7", "manager-a", "PAID", 11, new Date(2026, 10, 1), { paidDate: PAST }),
  invoice("i8", "manager-a", "PAID", 22, new Date(2026, 9, 31, 23, 59, 59, 999), { paidDate: PAST }),
  // Oldest bucket is partial: twelve months back to the day
  invoice("i9", "admin-a", "PAID", 1111, new Date(2025, 10, 20), { paidDate: PAST }),
  invoice("i10", "admin-a", "PAID", 9999, new Date(2025, 10, 10), { paidDate: PAST }),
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
    vi.setSystemTime(new Date(2026, 10, 30, 23, 30));
    const paid = (id: string, paidDate: Date) => invoice(id, "admin-a", "PAID", 5000, NOV, { paidDate });
    const invoices = [
      paid("p1", new Date(2026, 10, 30, 0, 0)),
      paid("p2", new Date(2026, 10, 30, 23, 0)),
      paid("p3", new Date(2026, 11, 1, 0, 0)),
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
    const [ops, options] = (fakePrisma.$transaction as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(ops).toHaveLength(13);
    // Read Committed gives each aggregate its own snapshot, so an invoice moved
    // between two of them could land in both months or neither.
    expect(options).toEqual({ isolationLevel: "RepeatableRead" });
  });
});

it("counts a payment received on the last day of the month, and not one from the next", async () => {
  const lastDay = new Date(2026, 10, 30, 14);
  vi.setSystemTime(lastDay);
  const invoices = [
    invoice("last", "admin-a", "PAID", 800, NOV, { paidDate: lastDay }),
    invoice("next", "admin-a", "PAID", 50, NOV, { paidDate: new Date(2026, 11, 1) }),
  ];
  seed({ user: USERS, invoice: invoices, invoicePayment: paymentsFor(invoices) });
  expect((await analyticsFor("admin-a")).stats.paidThisMonth).toBe(800);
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
