/**
 * CRM audit fix 1 (17/12/2026): payment reminders for unpaid invoices.
 * Off per business until switched on; once per invoice per stage; never for
 * an invoice paid or voided since it was picked; never for a lapsed licence;
 * one business's switch never turns on another's reminders.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  invoiceFindMany: vi.fn(),
  invoiceFindUnique: vi.fn(),
  settingsFindMany: vi.fn(),
  reminderCreate: vi.fn(),
  reminderUpdate: vi.fn(),
  reminderFindUnique: vi.fn(),
  owner: vi.fn(),
  sub: vi.fn(),
  send: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    invoice: { findMany: m.invoiceFindMany, findUnique: m.invoiceFindUnique },
    businessPaymentSettings: { findMany: m.settingsFindMany },
    paymentReminder: {
      create: m.reminderCreate,
      update: m.reminderUpdate,
      findUnique: m.reminderFindUnique,
    },
  },
}));
vi.mock("@/lib/organization-credits", () => ({
  getEffectiveSubscription: m.sub,
  getResourceTenantOwner: m.owner,
}));
vi.mock("@/lib/email/resolve-platform-config", () => ({
  isEmailServiceConfigured: () => true,
}));
vi.mock("@/lib/email/send-transactional", () => ({ sendTransactionalEmail: m.send }));
vi.mock("@/lib/email", () => ({
  getFromEmail: () => "noreply@restoreassist.app",
  withEmailTimeout: <T,>(p: Promise<T>) => p,
}));

import { daysUntilDue, sendInvoiceReminders, stageFor } from "../overdue-reminders";

// When the job runs: 21:00 UTC on the 17th is 08:00 on 18 December in Sydney.
const NOW = new Date("2026-12-17T21:00:00Z");
// A due date as the app stores it: midnight UTC on the day.
const daysAgo = (n: number) => new Date(Date.UTC(2026, 11, 18 - n));

function candidate(id: string, userId: string, due: Date) {
  return { id, userId, createdAt: daysAgo(40), invoiceNumber: `INV-${id}`, dueDate: due, customerEmail: "c@x.com", publicTokenExpiresAt: null };
}
function fresh(over: Partial<Record<string, unknown>> = {}) {
  return {
    status: "SENT",
    amountDue: 55000,
    dueDate: daysAgo(7),
    invoiceNumber: "INV-1",
    customerName: "Client",
    customerEmail: "c@x.com",
    publicToken: "tok_1234567890abcdef",
    user: { name: "Owner", email: "o@biz.com", businessName: "Coastal Restorations", businessEmail: "accounts@biz.com", businessPhone: null, organizationId: null },
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.owner.mockImplementation(async (u: string) => u);
  m.sub.mockResolvedValue({ subscriptionStatus: "ACTIVE" });
  m.reminderCreate.mockResolvedValue({ id: "rem_1" });
  m.reminderUpdate.mockResolvedValue({});
  m.invoiceFindUnique.mockResolvedValue(fresh());
  m.send.mockResolvedValue({ data: { id: "e1" }, error: null });
});

describe("stages", () => {
  it.each([
    [4, null], [3, "BEFORE_DUE"], [1, "BEFORE_DUE"], [0, "ON_DUE_DATE"],
    [-1, null], [-6, null], [-7, "OVERDUE_1"], [-13, "OVERDUE_1"],
    [-14, "OVERDUE_2"], [-30, "OVERDUE_3"], [-44, "OVERDUE_3"],
  ])("%i days until due -> %s", (d, stage) => {
    expect(stageFor(d)).toBe(stage);
  });

  it("counts whole days from today", () => {
    expect(daysUntilDue(daysAgo(7), NOW)).toBe(-7);
  });

  it("uses the Australian day, not the server's, so due today is sent on the day (RA-9211)", () => {
    // Job runs 21:00 UTC on the 17th; the invoice is due on the 18th.
    expect(daysUntilDue(new Date("2026-12-18T00:00:00Z"), NOW)).toBe(0);
  });
});

describe("sendInvoiceReminders", () => {
  it("sends nothing for a business that has not switched reminders on", async () => {
    m.invoiceFindMany.mockResolvedValue([candidate("1", "owner_a", daysAgo(7))]);
    m.settingsFindMany.mockResolvedValue([{ userId: "owner_other" }]);

    const r = await sendInvoiceReminders({ now: NOW });

    expect(m.reminderCreate).not.toHaveBeenCalled();
    expect(m.send).not.toHaveBeenCalled();
    expect(r.metadata?.skippedNotEnabled).toBe(1);
  });

  it("one business switching on does not send for another business", async () => {
    m.invoiceFindMany.mockResolvedValue([
      candidate("a1", "owner_a", daysAgo(7)),
      candidate("b1", "owner_b", daysAgo(7)),
    ]);
    m.settingsFindMany.mockResolvedValue([{ userId: "owner_a" }]);

    await sendInvoiceReminders({ now: NOW });

    expect(m.reminderCreate).toHaveBeenCalledTimes(1);
    expect(m.reminderCreate.mock.calls[0][0].data.invoiceId).toBe("a1");
    expect(m.send).toHaveBeenCalledTimes(1);
  });

  it("claims, sends from the business's name with its reply-to, and marks it sent", async () => {
    m.invoiceFindMany.mockResolvedValue([candidate("1", "owner_a", daysAgo(7))]);
    m.settingsFindMany.mockResolvedValue([{ userId: "owner_a" }]);

    const r = await sendInvoiceReminders({ now: NOW });

    expect(m.reminderCreate.mock.calls[0][0].data).toMatchObject({ invoiceId: "1", reminderType: "OVERDUE_1", status: "PENDING" });
    const email = m.send.mock.calls[0][0];
    expect(email.to).toBe("c@x.com");
    expect(email.replyTo).toBe("accounts@biz.com");
    expect(email.subject).toBe("Invoice INV-1 from Coastal Restorations is overdue");
    expect(m.reminderUpdate).toHaveBeenCalledWith({ where: { id: "rem_1" }, data: expect.objectContaining({ status: "SENT" }) });
    expect(r.itemsProcessed).toBe(1);
  });

  it("sends each stage once: a second run finds the claim and sends nothing", async () => {
    m.invoiceFindMany.mockResolvedValue([candidate("1", "owner_a", daysAgo(7))]);
    m.settingsFindMany.mockResolvedValue([{ userId: "owner_a" }]);
    m.reminderCreate.mockRejectedValue(Object.assign(new Error("dup"), { code: "P2002" }));

    const r = await sendInvoiceReminders({ now: NOW });

    expect(m.send).not.toHaveBeenCalled();
    expect(r.metadata?.skippedAlreadySent).toBe(1);
  });

  it.each([
    ["paid since it was picked", { status: "PAID", amountDue: 0 }],
    ["cancelled", { status: "CANCELLED" }],
    ["written off", { status: "WRITTEN_OFF" }],
  ])("does not chase an invoice %s, and cancels the claim", async (_l, over) => {
    m.invoiceFindMany.mockResolvedValue([candidate("1", "owner_a", daysAgo(7))]);
    m.settingsFindMany.mockResolvedValue([{ userId: "owner_a" }]);
    m.invoiceFindUnique.mockResolvedValue(fresh(over));

    await sendInvoiceReminders({ now: NOW });

    expect(m.send).not.toHaveBeenCalled();
    expect(m.reminderUpdate).toHaveBeenCalledWith({ where: { id: "rem_1" }, data: { status: "CANCELLED" } });
  });

  it("does not send for a lapsed licence", async () => {
    m.invoiceFindMany.mockResolvedValue([candidate("1", "owner_a", daysAgo(7))]);
    m.settingsFindMany.mockResolvedValue([{ userId: "owner_a" }]);
    m.sub.mockResolvedValue({ subscriptionStatus: "EXPIRED" });

    const r = await sendInvoiceReminders({ now: NOW });

    expect(m.send).not.toHaveBeenCalled();
    expect(r.metadata?.skippedLicence).toBe(1);
  });

  it("records a failed send as FAILED", async () => {
    m.invoiceFindMany.mockResolvedValue([candidate("1", "owner_a", daysAgo(7))]);
    m.settingsFindMany.mockResolvedValue([{ userId: "owner_a" }]);
    m.send.mockResolvedValue({ data: null, error: { message: "rejected" } });

    const r = await sendInvoiceReminders({ now: NOW });

    expect(m.reminderUpdate).toHaveBeenCalledWith({ where: { id: "rem_1" }, data: { status: "FAILED" } });
    expect(r.metadata?.failed).toBe(1);
  });

  it("dry run claims nothing and sends nothing", async () => {
    m.invoiceFindMany.mockResolvedValue([candidate("1", "owner_a", daysAgo(7))]);
    m.settingsFindMany.mockResolvedValue([{ userId: "owner_a" }]);
    m.reminderFindUnique.mockResolvedValue(null);

    const r = await sendInvoiceReminders({ now: NOW, dryRun: true });

    expect(m.reminderCreate).not.toHaveBeenCalled();
    expect(m.send).not.toHaveBeenCalled();
    expect(r.metadata?.wouldSend).toBe(1);
  });

  it("skips days with no stage (2 days overdue)", async () => {
    m.invoiceFindMany.mockResolvedValue([candidate("1", "owner_a", daysAgo(2))]);
    m.settingsFindMany.mockResolvedValue([{ userId: "owner_a" }]);

    await sendInvoiceReminders({ now: NOW });

    expect(m.reminderCreate).not.toHaveBeenCalled();
  });

  it("reads only businesses with reminders on, so others cannot crowd them out (RA-9211)", async () => {
    m.invoiceFindMany.mockResolvedValue([]);
    m.settingsFindMany.mockResolvedValue([{ userId: "owner_a" }]);
    await sendInvoiceReminders({ now: NOW });
    expect(m.settingsFindMany.mock.calls[0][0].where).toEqual({ remindersEnabled: true });
    expect(m.invoiceFindMany.mock.calls[0][0].where.user).toEqual({
      OR: [{ id: { in: ["owner_a"] } }, { organization: { ownerId: { in: ["owner_a"] } } }],
    });
  });

  it("reads every page, not only the first 200 (RA-9211)", async () => {
    m.settingsFindMany.mockResolvedValue([{ userId: "owner_a" }]);
    const full = Array.from({ length: 200 }, (_, i) => candidate(`p1-${i}`, "owner_a", daysAgo(2)));
    m.invoiceFindMany
      .mockResolvedValueOnce(full)
      .mockResolvedValueOnce([candidate("last", "owner_a", daysAgo(7))]);
    const r = await sendInvoiceReminders({ now: NOW });
    expect(m.invoiceFindMany.mock.calls[1][0].where.id).toEqual({ gt: "p1-199" });
    expect(m.reminderCreate.mock.calls[0][0].data.invoiceId).toBe("last");
    expect(r.itemsProcessed).toBe(1);
  });

  it("goes by the business that raised the invoice, not where its author works now (RA-9211)", async () => {
    // The author's own account is in the page, but the invoice belongs to a
    // business that has not switched reminders on, or cannot be proven.
    m.settingsFindMany.mockResolvedValue([{ userId: "owner_a" }]);
    m.invoiceFindMany.mockResolvedValue([
      candidate("old", "staff", daysAgo(7)),
      candidate("unknown", "staff", daysAgo(7)),
    ]);
    m.owner.mockResolvedValueOnce("owner_before").mockResolvedValueOnce(null);
    const r = await sendInvoiceReminders({ now: NOW });
    expect(m.owner).toHaveBeenCalledWith("staff", daysAgo(40));
    expect(m.send).not.toHaveBeenCalled();
    expect(r.metadata?.skippedNotEnabled).toBe(2);
  });

  it("carries on when one invoice fails (RA-9211)", async () => {
    m.settingsFindMany.mockResolvedValue([{ userId: "owner_a" }]);
    m.invoiceFindMany.mockResolvedValue([
      candidate("bad", "owner_a", daysAgo(7)),
      candidate("good", "owner_a", daysAgo(7)),
    ]);
    m.reminderCreate.mockRejectedValueOnce(new Error("database hiccup"));
    const r = await sendInvoiceReminders({ now: NOW });
    expect(r.metadata?.errors).toBe(1);
    expect(r.metadata?.sent).toBe(1);
  });

  it("does not send a link that has expired since it was picked (RA-9211)", async () => {
    m.settingsFindMany.mockResolvedValue([{ userId: "owner_a" }]);
    m.invoiceFindMany.mockResolvedValue([candidate("1", "owner_a", daysAgo(7))]);
    m.invoiceFindUnique.mockResolvedValue(fresh({ publicTokenExpiresAt: daysAgo(1) }));
    await sendInvoiceReminders({ now: NOW });
    expect(m.send).not.toHaveBeenCalled();
    expect(m.reminderUpdate).toHaveBeenCalledWith({ where: { id: "rem_1" }, data: { status: "CANCELLED" } });
  });
});
