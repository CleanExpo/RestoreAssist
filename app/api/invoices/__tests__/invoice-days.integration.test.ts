/**
 * An invoice's days and totals on real Postgres, through the real handlers.
 * Older dates were kept with a time: 15:00 UTC is already the next day where
 * the business is.
 *
 * Runs only when DATABASE_URL is set (`npm run test:db`).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({ getServerSession: (...a: unknown[]) => getServerSession(...a) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

import { prisma } from "@/lib/prisma";
import { GET as LIST } from "../route";
import { GET as OPEN, PUT } from "../[id]/route";
import { GET as PAYMENTS } from "../payments/route";
import { GET as TOTALS } from "../analytics/route";
import { GET as OPEN_LINK } from "../public/[token]/route";
import { GET as DASHBOARD } from "../../analytics/dashboard-stats/route";
import { getUnpaidInvoices } from "@/lib/office-agents/owner-tools";

const S = `inv-days-${Date.now().toString(36)}`;
const NOW = new Date("2027-04-10T02:00:00Z");
let userId = "";
let made = 0;

const get = (path: string) => new NextRequest(`http://localhost/api/invoices${path}`);
const invoice = (data: object) =>
  prisma.invoice.create({
    data: {
      userId,
      invoiceNumber: `${S}-${++made}`,
      status: "SENT",
      customerName: "Mock Customer",
      customerEmail: "mock@example.test",
      invoiceDate: new Date("2027-01-01T00:00:00Z"),
      dueDate: new Date("2027-05-01T00:00:00Z"),
      subtotalExGST: 1000,
      gstAmount: 100,
      totalIncGST: 1100,
      amountPaid: 0,
      amountDue: 1100,
      ...data,
    },
  });
const day = (value: string) => value.slice(0, 10);

describe.skipIf(!process.env.DATABASE_URL)("an invoice's days and totals", () => {
  beforeAll(async () => {
    const user = await prisma.user.create({
      data: { email: `${S}@test.local`, role: "ADMIN", subscriptionStatus: "TRIAL" },
    });
    userId = user.id;
    const org = await prisma.organization.create({
      data: { name: S, ownerId: userId, country: "AU", timezone: "Australia/Brisbane" },
    });
    await prisma.user.update({ where: { id: userId }, data: { organizationId: org.id } });
  });
  beforeEach(async () => {
    getServerSession.mockResolvedValue({ user: { id: userId } });
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    await prisma.invoice.deleteMany({ where: { userId } });
  });
  afterAll(async () => {
    vi.useRealTimers();
    await prisma.invoice.deleteMany({ where: { userId } });
    await prisma.user.update({ where: { id: userId }, data: { organizationId: null } });
    await prisma.organization.deleteMany({ where: { ownerId: userId } });
    await prisma.user.delete({ where: { id: userId } });
  });

  it("gives an older date as the same day in the list, on the page and to the customer", async () => {
    const one = await invoice({
      invoiceDate: new Date("2027-03-31T15:00:00Z"),
      dueDate: new Date("2027-04-30T00:00:00Z"),
      publicToken: `${S}-public-token`,
      publicTokenExpiresAt: new Date("2027-06-01T00:00:00Z"),
      status: "VIEWED",
    });
    const params = Promise.resolve({ id: one.id });
    const shown = [
      (await (await LIST(get(""))).json()).invoices[0],
      (await (await OPEN(get(`/${one.id}`), { params })).json()).invoice,
      (await (await OPEN_LINK(get(""), { params: Promise.resolve({ token: `${S}-public-token` }) })).json()).invoice,
    ];
    for (const { invoiceDate, dueDate } of shown) {
      expect([invoiceDate, dueDate]).toEqual(["2027-04-01T00:00:00.000Z", "2027-04-30T00:00:00.000Z"]);
    }
  });

  it("refuses a due date before the day an older invoice was made", async () => {
    const one = await invoice({ status: "DRAFT", invoiceDate: new Date("2027-03-31T15:00:00Z") });
    const put = (dueDate: string) =>
      PUT(
        new NextRequest("http://localhost/api/invoices/x", {
          method: "PUT",
          body: JSON.stringify({ dueDate, expectedUpdatedAt: one.updatedAt }),
        }),
        { params: Promise.resolve({ id: one.id }) },
      );
    expect((await put("2027-03-31")).status).toBe(400);
    expect((await put("2027-04-01")).status).toBe(200);
  });

  it("finds both kinds of date by the day they were here", async () => {
    for (const at of ["2027-03-31T13:59:00Z", "2027-03-31T15:00:00Z", "2027-04-01T00:00:00Z", "2027-04-01T14:00:00Z"]) {
      const { id } = await invoice({ invoiceDate: new Date(at) });
      await prisma.invoicePayment.create({
        data: { invoiceId: id, userId, amount: 1, paymentMethod: "CASH", paymentDate: new Date(at) },
      });
    }
    const { invoices } = await (await LIST(get("?from=2027-04-01&to=2027-04-01"))).json();
    expect(invoices.map((one: { invoiceDate: string }) => day(one.invoiceDate))).toEqual(["2027-04-01", "2027-04-01"]);
    const { payments } = await (await PAYMENTS(get("/payments?from=2027-04-01&to=2027-04-01"))).json();
    expect(payments.map((one: { paymentDate: string }) => day(one.paymentDate))).toEqual(["2027-04-01", "2027-04-01"]);
    expect((await LIST(get("?from=soon"))).status).toBe(400);
    expect((await PAYMENTS(get("/payments?to=soon"))).status).toBe(400);
  });

  it("gives every payment once, a page at a time, under the name on its invoice", async () => {
    const { id } = await invoice({});
    await prisma.invoicePayment.createMany({
      data: Array.from({ length: 203 }, (_, i) => ({
        id: `${S}_p_${i}`,
        invoiceId: id,
        userId,
        amount: 1,
        paymentMethod: "CASH" as const,
        paymentDate: new Date("2027-04-02T00:00:00Z"),
      })),
    });
    const first = await (await PAYMENTS(get("/payments"))).json();
    expect(first.payments).toHaveLength(200);
    expect(first.payments[0].invoice).toMatchObject({ customerName: "Mock Customer", invoiceDate: "2027-01-01T00:00:00.000Z" });
    const second = await (await PAYMENTS(get(`/payments?after=${encodeURIComponent(first.next)}`))).json();
    expect(second.next).toBeNull();
    expect(new Set([...first.payments, ...second.payments].map((one) => one.id)).size).toBe(203);
    expect((await PAYMENTS(get("/payments?after=nowhere"))).status).toBe(400);
  });

  it("sorts what is owed by whole days late, over every invoice", async () => {
    const due = async (on: string) => invoice({ dueDate: new Date(on) });
    // Today is 10 April. The day it is due, it isn't late.
    await due("2027-04-10T00:00:00Z");
    await due("2027-04-09T00:00:00Z");
    await due("2027-03-12T00:00:00Z"); // 29 days
    await due("2027-03-11T00:00:00Z"); // 30
    await due("2027-02-09T00:00:00Z"); // 60
    await due("2027-02-08T00:00:00Z"); // 61
    await due("2027-01-10T00:00:00Z"); // 90
    await due("2027-01-09T00:00:00Z"); // 91
    const { ageing } = await (await TOTALS(get("/analytics"))).json();
    expect(ageing.map((one: { count: number }) => one.count)).toEqual([2, 2, 2, 1]);
    expect(ageing[0].amount).toBe(2200);
  });

  it("names the biggest customers from every issued invoice", async () => {
    await prisma.invoice.createMany({
      data: Array.from({ length: 101 }, (_, i) => ({
        userId,
        invoiceNumber: `${S}-many-${i}`,
        status: "PAID" as const,
        customerName: "Many Small",
        customerEmail: "many@example.test",
        invoiceDate: new Date("2027-04-01T00:00:00Z"),
        dueDate: new Date("2027-05-01T00:00:00Z"),
        subtotalExGST: 10,
        gstAmount: 1,
        totalIncGST: 11,
        amountPaid: 11,
        amountDue: 0,
      })),
    });
    await invoice({ customerName: "One Large", totalIncGST: 5000, amountDue: 300 });
    await invoice({ customerName: "Only A Draft", status: "DRAFT", totalIncGST: 9000 });
    const { topClients } = await (await TOTALS(get("/analytics"))).json();
    expect(topClients).toEqual([
      { name: "One Large", totalInvoiced: 5000, invoiceCount: 1, outstanding: 300 },
      { name: "Many Small", totalInvoiced: 1111, invoiceCount: 101, outstanding: 0 },
    ]);
  });

  it("counts this month's invoices by the business's month, to its end", async () => {
    await invoice({ invoiceDate: new Date("2027-03-31T00:00:00Z"), totalIncGST: 100 });
    await invoice({ invoiceDate: new Date("2027-03-31T15:00:00Z"), totalIncGST: 1000 });
    await invoice({ invoiceDate: new Date("2027-04-30T00:00:00Z"), totalIncGST: 10000 });
    await invoice({ invoiceDate: new Date("2027-05-01T00:00:00Z"), totalIncGST: 100000 });
    const stats = await (await DASHBOARD(new NextRequest("http://localhost/api/analytics/dashboard-stats"))).json();
    expect(stats.revenueMtdAud).toBe(110);
  });

  it("does not tell the assistant an invoice is late on the day it is due", async () => {
    await invoice({ dueDate: new Date("2027-04-10T00:00:00Z") });
    await invoice({ dueDate: new Date("2027-04-09T00:00:00Z") });
    const { facts } = await getUnpaidInvoices(
      { userId, organizationId: null, session: { user: { id: userId } }, now: NOW },
      { jobs: { userId }, money: { userId } },
    );
    expect(facts).toMatchObject({ overdue: [{ count: 1 }], oldestOverdue: [{ daysOverdue: 1 }] });
  });

  it("answers a save with the days the page is given when it opens", async () => {
    const one = await invoice({ status: "DRAFT", invoiceDate: new Date("2027-03-31T15:00:00Z") });
    const params = Promise.resolve({ id: one.id });
    const res = await PUT(
      new NextRequest("http://localhost/api/invoices/x", {
        method: "PUT",
        body: JSON.stringify({ terms: "Seven days", expectedUpdatedAt: one.updatedAt }),
      }),
      { params },
    );
    const opened = await (await OPEN(get(`/${one.id}`), { params })).json();
    expect((await res.json()).invoice.invoiceDate).toBe("2027-04-01T00:00:00.000Z");
    expect(opened).toMatchObject({ timeZone: "Australia/Brisbane", invoice: { invoiceDate: "2027-04-01T00:00:00.000Z" } });
  });

  it("finds every late invoice under Overdue, and none that isn't", async () => {
    const late = { dueDate: new Date("2027-04-09T00:00:00Z") };
    const numbers = [];
    for (const status of ["SENT", "VIEWED", "PARTIALLY_PAID", "OVERDUE"] as const) {
      numbers.push((await invoice({ ...late, status })).invoiceNumber);
    }
    await invoice({ ...late, status: "PAID", amountDue: 0 });
    await invoice({ ...late, status: "DRAFT" });
    // A reduction still to be given asks nobody for money.
    await invoice({ ...late, totalIncGST: -1100, amountDue: -1100 });
    await invoice({ dueDate: new Date("2027-04-10T00:00:00Z") });
    const { invoices, timeZone } = await (await LIST(get("?status=OVERDUE"))).json();
    expect(invoices.map((one: { invoiceNumber: string }) => one.invoiceNumber).sort()).toEqual(numbers.sort());
    expect(timeZone).toBe("Australia/Brisbane");
    const { facts } = await getUnpaidInvoices(
      { userId, organizationId: null, session: { user: { id: userId } }, now: NOW },
      { jobs: { userId }, money: { userId } },
    );
    expect(facts).toMatchObject({ overdue: [{ count: 4 }] });
  });

  it.each(["after=2027-01-01_", "after=1_x", "after=2027-01-01_x", "reconciled=maybe", "method=EFT", "from=2027-02-30", "from=2027-02-02&to=2027-02-01"])(
    "refuses a payment list asked for with %s",
    async (query) => {
      expect((await PAYMENTS(get(`/payments?${query}`))).status).toBe(400);
    },
  );

  it("tells an older page of the register that it was given only a part", async () => {
    const { id } = await invoice({});
    const pay = { invoiceId: id, userId, amount: 1, paymentMethod: "CASH" as const, paymentDate: NOW };
    await prisma.invoicePayment.create({ data: pay });
    expect(await (await PAYMENTS(get("/payments"))).json()).toMatchObject({ next: null, truncated: false });
    await prisma.invoicePayment.createMany({ data: Array.from({ length: 200 }, () => pay) });
    expect((await (await PAYMENTS(get("/payments"))).json()).truncated).toBe(true);
  });
});
