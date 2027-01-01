/**
 * Real-database proof that an invoice with no workspace, which is how the app
 * creates them, can be paid by card to its own business and to no other.
 *
 * Two businesses, each with a connected Stripe account and the payments pack.
 * A manager of the first makes invoices, then later moves to the second.
 *
 * Runs only when DATABASE_URL is set (npm run test:db).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type Stripe from "stripe";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/lifecycle/subscribers/invoice-paid", () => ({
  onInvoicePaid: vi.fn().mockResolvedValue({ ok: true }),
}));

import { POST as createInvoice } from "@/app/api/invoices/route";
import { PAYMENTS_SKU } from "@/lib/billing/payments-addon";
import { prisma } from "@/lib/prisma";
import { GET as openLink } from "@/app/api/invoices/public/[token]/route";
import { invoiceIssuer } from "../invoice-issuer";
import { getInvoiceOnlinePayment } from "../online-payment-availability";
import { raiseUnrecordedPayment } from "../payment-alerts";
import { reconcileInvoicePaymentIntent } from "../reconcile-stripe-payment-intent";

if (process.env.RELEASE_DB_PROFILE === "1" && !process.env.DATABASE_URL) {
  throw new Error("RELEASE_DB_PROFILE requires DATABASE_URL; invoice business may not skip");
}

const S = `inv-biz-${Date.now().toString(36)}`;
const DAY = 86_400_000;
const flagBefore = process.env.INVOICE_ONLINE_PAYMENT_ENABLED;

interface Business {
  owner: string;
  org: string;
  workspace: string;
  account: string;
}
let a: Business;
let b: Business;
let managerId = "";

async function makeBusiness(key: string): Promise<Business> {
  const owner = await prisma.user.create({
    data: { email: `${S}-${key}@test.local`, role: "ADMIN", subscriptionStatus: "TRIAL" },
  });
  const org = await prisma.organization.create({
    data: { name: `${S} ${key}`, ownerId: owner.id, country: "AU" },
  });
  await prisma.user.update({ where: { id: owner.id }, data: { organizationId: org.id } });
  const account = `acct_${S}_${key}`;
  const workspace = await prisma.workspace.create({
    data: {
      name: `${S} ${key}`,
      slug: `${S}-${key}`,
      ownerId: owner.id,
      status: "READY",
      stripeConnectAccountId: account,
      stripeConnectChargesEnabled: true,
    },
  });
  await prisma.featureEntitlement.create({
    data: { workspaceId: workspace.id, sku: PAYMENTS_SKU, active: true },
  });
  return { owner: owner.id, org: org.id, workspace: workspace.id, account };
}

async function joins(business: Business, when: Date) {
  await prisma.userInvite.create({
    data: {
      token: `${S}-${business.org}`,
      email: `${S}-manager@test.local`,
      role: "MANAGER",
      organizationId: business.org,
      createdById: business.owner,
      expiresAt: new Date(Date.now() + DAY),
      usedAt: when,
      acceptedUserId: managerId,
    },
  });
  await prisma.user.update({
    where: { id: managerId },
    data: { organizationId: business.org },
  });
}

/** Made through the app's own route, then sent. */
async function sentInvoiceBy(userId: string) {
  getServerSession.mockResolvedValue({ user: { id: userId } });
  const res = await createInvoice(
    new NextRequest("http://localhost/api/invoices", {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({
        customerName: "Synthetic Customer",
        customerEmail: "synthetic@example.test",
        dueDate: new Date(Date.now() + DAY).toISOString(),
        lineItems: [{ description: "Drying", quantity: 1, unitPrice: 10_000 }],
      }),
    }),
  );
  expect(res.status).toBeLessThan(300);
  const made = await prisma.invoice.findFirstOrThrow({
    where: { userId },
    orderBy: { createdAt: "desc" },
  });
  return prisma.invoice.update({ where: { id: made.id }, data: { status: "SENT" } });
}

type Invoice = Awaited<ReturnType<typeof sentInvoiceBy>>;

function payment(invoice: Invoice, account: string, key: string) {
  const pi = {
    id: `pi_${S}_${key}`,
    object: "payment_intent",
    status: "succeeded",
    amount_received: invoice.amountDue,
    currency: "aud",
    latest_charge: `ch_${S}_${key}`,
    created: 1_786_250_000,
    metadata: {
      type: "invoice",
      invoiceId: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      userId: invoice.userId,
    },
  } as unknown as Stripe.PaymentIntent;
  const event = {
    id: `evt_${S}_${key}`,
    type: "payment_intent.succeeded",
    account,
    data: { object: pi },
  } as unknown as Stripe.Event;
  return { event, pi };
}

describe.skipIf(!process.env.DATABASE_URL)("card payment of an invoice with no workspace", () => {
  let ownersInvoice: Invoice;
  let managersInvoice: Invoice;
  let unpaidInvoice: Invoice;

  beforeAll(async () => {
    process.env.INVOICE_ONLINE_PAYMENT_ENABLED = "true";
    vi.spyOn(console, "error").mockImplementation(() => {});
    a = await makeBusiness("a");
    b = await makeBusiness("b");
    managerId = (
      await prisma.user.create({
        data: { email: `${S}-manager@test.local`, role: "MANAGER" },
      })
    ).id;
    await joins(a, new Date(Date.now() - 30 * DAY));
    ownersInvoice = await sentInvoiceBy(a.owner);
    managersInvoice = await sentInvoiceBy(managerId);
    unpaidInvoice = await sentInvoiceBy(managerId);
  });

  afterAll(async () => {
    if (flagBefore === undefined) delete process.env.INVOICE_ONLINE_PAYMENT_ENABLED;
    else process.env.INVOICE_ONLINE_PAYMENT_ENABLED = flagBefore;
  });

  it("leaves the invoice's workspace empty, which bookkeeping sync matches on", () => {
    expect([ownersInvoice.workspaceId, managersInvoice.workspaceId]).toEqual([null, null]);
  });

  it("offers payment on the business's own account, whoever in it made the invoice", async () => {
    for (const invoice of [ownersInvoice, managersInvoice]) {
      expect(await getInvoiceOnlinePayment(invoice)).toEqual({
        available: true,
        workspaceId: a.workspace,
        stripeAccountId: a.account,
      });
    }
  });

  it("refuses a payment that arrived on another business's account", async () => {
    const { event, pi } = payment(managersInvoice, b.account, "wrong");
    const r = await reconcileInvoicePaymentIntent(event, pi, { connectedAccountId: b.account });
    expect(r.kind).toBe("account-mismatch");
    expect(await prisma.invoicePayment.count({ where: { invoiceId: managersInvoice.id } })).toBe(0);
  });

  it("records a payment on its own business's account, once", async () => {
    const { event, pi } = payment(managersInvoice, a.account, "right");
    const opts = { connectedAccountId: a.account };
    expect((await reconcileInvoicePaymentIntent(event, pi, opts)).kind).toBe("recorded");
    expect((await reconcileInvoicePaymentIntent(event, pi, opts)).kind).toBe("already-recorded");
    const after = await prisma.invoice.findUniqueOrThrow({ where: { id: managersInvoice.id } });
    expect([after.status, after.amountDue, after.workspaceId]).toEqual(["PAID", 0, null]);
  });

  it("still records money already paid when the workspace is no longer ready", async () => {
    await prisma.workspace.update({ where: { id: a.workspace }, data: { status: "SUSPENDED" } });
    try {
      const { event, pi } = payment(ownersInvoice, a.account, "late");
      const r = await reconcileInvoicePaymentIntent(event, pi, { connectedAccountId: a.account });
      expect(r.kind).toBe("recorded");
    } finally {
      await prisma.workspace.update({ where: { id: a.workspace }, data: { status: "READY" } });
    }
  });

  it("tells the owner when money for a manager's invoice could not be recorded", async () => {
    const { pi } = payment(unpaidInvoice, a.account, "untold");
    await raiseUnrecordedPayment(pi, a.account);
    const told = await prisma.notification.findMany({
      where: { message: { contains: pi.id } },
      select: { userId: true, link: true },
    });
    expect(told.map((n) => n.userId).sort()).toEqual([a.owner, managerId].sort());
    expect(told[0].link).toBe(`/dashboard/invoices/${unpaidInvoice.id}`);
  });

  it("never pays the business its maker joined later", async () => {
    await joins(b, new Date());
    expect(await getInvoiceOnlinePayment(unpaidInvoice)).toEqual({
      available: false,
      reason: "NO_WORKSPACE",
    });
    const { event, pi } = payment(unpaidInvoice, b.account, "moved");
    const r = await reconcileInvoicePaymentIntent(event, pi, { connectedAccountId: b.account });
    expect(r.kind).toBe("account-mismatch");
  });

  it("heads and dates an invoice as the business that issued it, after its maker has moved", async () => {
    await prisma.organization.update({ where: { id: b.org }, data: { country: "NZ", timezone: "Pacific/Auckland" } });
    await prisma.organization.update({ where: { id: a.org }, data: { timezone: "Australia/Brisbane" } });
    for (const [business, name] of [[a, "a"], [b, "b"]] as const) {
      await prisma.user.update({ where: { id: business.owner }, data: { businessName: `${S} ${name}` } });
    }
    await prisma.user.update({
      where: { id: managerId },
      data: { organizationLeftId: a.org, organizationLeftAt: new Date(Date.now() - 1000) },
    });
    await prisma.invoice.update({
      where: { id: unpaidInvoice.id },
      data: {
        createdAt: new Date(Date.now() - DAY),
        // 1 April in Brisbane, and 2 April in Auckland.
        invoiceDate: new Date("2027-04-01T13:00:00Z"),
        publicToken: `${S}-moved`,
        publicTokenExpiresAt: new Date(Date.now() + DAY),
      },
    });
    const old = await prisma.invoice.findUniqueOrThrow({ where: { id: unpaidInvoice.id } });
    expect(await invoiceIssuer(old)).toMatchObject({
      seller: { businessName: `${S} a` },
      timeZone: "Australia/Brisbane",
    });
    expect(await invoiceIssuer({ userId: managerId, createdAt: new Date(Date.now() + 1000) })).toMatchObject({
      seller: { businessName: `${S} b` },
      timeZone: "Pacific/Auckland",
    });
    const res = await openLink(new NextRequest("http://localhost/api/invoices/public/x"), {
      params: Promise.resolve({ token: `${S}-moved` }),
    });
    const text = JSON.stringify((await res.json()).invoice);
    expect(text).toContain(`${S} a`);
    expect(text).not.toContain(`${S} b`);
    expect(text).toContain("2027-04-01T00:00:00.000Z");
  });

  it("puts no business's name on one made before its maker joined any", async () => {
    const before = await invoiceIssuer({ userId: managerId, createdAt: new Date(Date.now() - 90 * DAY) });
    expect(before?.seller.businessName).not.toContain(S);
  });

  it("tells the business that holds the money after its maker has moved", async () => {
    await prisma.invoiceAuditLog.create({
      data: {
        invoiceId: unpaidInvoice.id,
        action: "checkout_created",
        description: "fixture",
        metadata: { connectedAccountId: a.account },
      },
    });
    const { pi } = payment(unpaidInvoice, a.account, "after-move");
    await raiseUnrecordedPayment(pi, a.account);
    const told = await prisma.notification.findMany({
      where: { message: { contains: pi.id } },
      select: { userId: true },
    });
    // Not its maker either: they now work for the other business.
    expect(told.map((n) => n.userId)).toEqual([a.owner]);
  });
});
