/**
 * Tells a business when online payment and its invoices disagree: a payment
 * page that could not be closed, or money that arrived for an invoice that
 * cannot take it. Each is raised once, as an in-app notification and, when the
 * invoice still exists, a row in its history. Nothing is ever refunded here;
 * that is the business's decision.
 *
 * raiseCheckoutNotClosed never throws: it runs after staff work has been saved
 * and must not undo it. raiseUnrecordedPayment throws when the notice could not
 * be saved, so the webhook answers with a failure and Stripe sends the payment
 * again; otherwise nobody would know the money had arrived.
 */
import type { Prisma } from "@prisma/client";
import type Stripe from "stripe";
import { canSeeMoney } from "@/lib/auth/redact-money";
import { tryCreateNotification } from "@/lib/notifications";
import { reportError } from "@/lib/observability";
import { prisma } from "@/lib/prisma";
import { invoiceOwnerId, unlinkedInvoiceOwnsAccount, worksFor } from "./invoice-business";

interface AlertedInvoice {
  id: string;
  userId: string;
  invoiceNumber: string;
  workspace: { ownerId: string } | null;
}

/** Writes a history row under a fixed id, so a repeat adds nothing. */
async function recordOnce(
  id: string,
  data: Omit<Prisma.InvoiceAuditLogUncheckedCreateInput, "id">,
): Promise<void> {
  try {
    await prisma.invoiceAuditLog.create({ data: { id, ...data } });
  } catch (error) {
    if ((error as { code?: string } | null)?.code === "P2002") return;
    reportError(error, { stage: "invoice-payment-alert:history" });
  }
}

/**
 * Notifies those of `userIds` who may see prices. `key` makes it once each.
 * Throws when a notice could not be saved. Having nobody to tell is reported
 * and is not a failure, because trying again would not change it.
 */
async function notify(
  userIds: (string | null | undefined)[],
  key: string,
  notice: { title: string; message: string; type: "WARNING" | "ERROR"; link: string },
): Promise<void> {
  let told = 0;
  let failed = 0;
  for (const userId of new Set(userIds)) {
    if (!userId || !(await canSeeMoney({ user: { id: userId } }))) continue;
    if (await tryCreateNotification({ userId, ...notice, onceId: `${key}:${userId}` })) told++;
    else failed++;
  }
  if (failed > 0) {
    throw new Error(`The business could not be told: ${notice.title}`);
  }
  if (told === 0) {
    reportError(new Error(`No one in the business could be told: ${notice.title}`), {
      stage: "invoice-payment-alert:no-recipient",
      key,
    });
  }
}

/**
 * Who hears about an invoice: the owner of its business, and whoever made it
 * while they still work there.
 */
async function peopleOf(invoice: AlertedInvoice): Promise<string[]> {
  const ownerId = await invoiceOwnerId(invoice);
  if (!ownerId) return [];
  return (await worksFor(invoice.userId, ownerId)) ? [ownerId, invoice.userId] : [ownerId];
}

/** A payment page for this invoice is out of date and could not be closed. */
export async function raiseCheckoutNotClosed(
  invoice: AlertedInvoice,
  sessionId: string,
  why: "unreachable" | "under-way",
): Promise<void> {
  try {
    const message =
      why === "under-way"
        ? `Invoice ${invoice.invoiceNumber} changed while an online payment for it was already being processed. If that payment goes through for the old amount you will be told, so you can refund it or record it.`
        : `Invoice ${invoice.invoiceNumber} changed, but Stripe could not be reached to close its online payment page. The customer may still be able to pay the old amount until the page expires. Check your Stripe account.`;
    const key = `checkout-not-closed:${sessionId}`;
    await recordOnce(key, {
      invoiceId: invoice.id,
      userId: null,
      action: "checkout_close_failed",
      description: message,
      metadata: { sessionId, why },
    });
    await notify(await peopleOf(invoice), key, {
      title: "Online payment page still open",
      message,
      type: "WARNING",
      link: `/dashboard/invoices/${invoice.id}`,
    });
  } catch (error) {
    reportError(error, { stage: "invoice-payment-alert:not-closed" });
  }
}

/** Something in an accounting system that a person has to compare with here. */
export interface AccountingNotice {
  system: string;
  /** What it is about there. The same key is told once. */
  key: string;
  amountCents: number;
  why: string;
  /** A payment not added, a recorded one that changed, or the whole invoice. */
  kind: "added" | "changed" | "differs";
}

const ACCOUNTING_NOTICES = {
  added: { slug: "not-added", action: "payment_not_added" },
  changed: { slug: "changed", action: "external_payment_changed" },
  differs: { slug: "differs", action: "external_invoice_differs" },
} as const;

/**
 * An accounting system and the invoice here disagree, and nothing was changed.
 * Told once. Throws when it could not be saved, so the event is tried again.
 */
export async function raiseAccountingNotice(
  invoiceId: string,
  notice: AccountingNotice,
): Promise<void> {
  const invoice = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    select: { id: true, userId: true, invoiceNumber: true, workspace: { select: { ownerId: true } } },
  });
  if (!invoice) return;
  const money = `$${(notice.amountCents / 100).toFixed(2)}`;
  const { system, why, kind } = notice;
  const { slug, action } = ACCOUNTING_NOTICES[kind];
  const { title, message } = {
    added: {
      title: `A payment in ${system} needs a look`,
      message: `${system} has a payment of ${money} for invoice ${invoice.invoiceNumber}. It was not added here because ${why}. Check both. If it is missing here, record it on the invoice with the same reference as in ${system}.`,
    },
    changed: {
      title: `A payment changed in ${system}`,
      message: `A payment of ${money} recorded on invoice ${invoice.invoiceNumber} ${why} in ${system}. Nothing was changed here. Check both, and correct the one that is wrong.`,
    },
    differs: {
      title: `An invoice is different in ${system}`,
      message: `Invoice ${invoice.invoiceNumber} is not the same in ${system}: ${why}. Nothing was changed here. Check both, and correct the one that is wrong.`,
    },
  }[kind];
  const key = `accounting-payment-${slug}:${system}:${notice.key}`;
  // The history last: until the people are told, a repeat tells them.
  await notify(await peopleOf(invoice), key, {
    title,
    message,
    type: "WARNING",
    link: `/dashboard/invoices/${invoice.id}`,
  });
  await recordOnce(key, {
    invoiceId: invoice.id,
    userId: null,
    action,
    description: message,
    metadata: { system, key: notice.key, amount: notice.amountCents },
  });
}

/** Did this app open a checkout for this invoice on this account? */
async function openedOn(invoiceId: string, stripeAccountId: string): Promise<boolean> {
  const rows = await prisma.invoiceAuditLog.findMany({
    where: { invoiceId, action: "checkout_created" },
    orderBy: { createdAt: "desc" },
    take: 50,
    select: { metadata: true },
  });
  return rows.some(
    (r) =>
      (r.metadata as { connectedAccountId?: unknown } | null)?.connectedAccountId === stripeAccountId,
  );
}

/**
 * Money arrived that could not be recorded on its invoice.
 *
 * `connectedAccountId` is the Stripe account that took it, or undefined for
 * RestoreAssist's own. The payment's metadata names the invoice, and whoever
 * holds a connected account can write any metadata, so the invoice's business
 * is told only when the account is its own or one this app opened a checkout
 * on. Otherwise the account's own business is told, without the invoice.
 *
 * Throws when the notice could not be saved (see the top of this file).
 */
export async function raiseUnrecordedPayment(
  payment: Stripe.PaymentIntent,
  connectedAccountId: string | null | undefined,
): Promise<void> {
  try {
    const { type, invoiceId, userId: payeeId } = payment.metadata ?? {};
    if (type !== "invoice" || !invoiceId) return;

    const invoice = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      select: {
        id: true,
        userId: true,
        invoiceNumber: true,
        createdAt: true,
        workspace: { select: { ownerId: true, stripeConnectAccountId: true } },
      },
    });
    const onOwnAccount = connectedAccountId !== undefined;
    const trusted =
      invoice !== null &&
      (!onOwnAccount ||
        (connectedAccountId !== null &&
          ((invoice.workspace
            ? invoice.workspace.stripeConnectAccountId === connectedAccountId
            : await unlinkedInvoiceOwnsAccount(invoice, connectedAccountId)) ||
            (await openedOn(invoice.id, connectedAccountId)))));

    const money = `$${(payment.amount_received / 100).toFixed(2)} ${payment.currency.toUpperCase()}`;
    const where = onOwnAccount
      ? "The money is in your Stripe account. Check it there, then refund the customer or record the payment."
      : "The money is in RestoreAssist's Stripe account, not yours. Contact support to have it sorted out.";
    const key = `payment-not-recorded:${payment.id}`;
    const title = "Payment received but not recorded";

    const holder = connectedAccountId
      ? await prisma.workspace.findUnique({
          where: { stripeConnectAccountId: connectedAccountId },
          select: { ownerId: true },
        })
      : null;

    if (invoice && trusted) {
      const message = `A customer paid ${money} online for invoice ${invoice.invoiceNumber}, but the invoice could not take it (it was changed, closed or already paid). ${where} Stripe payment ${payment.id}.`;
      await recordOnce(key, {
        invoiceId: invoice.id,
        userId: null,
        action: "payment_not_recorded",
        description: message,
        metadata: {
          paymentIntentId: payment.id,
          amount: payment.amount_received,
          currency: payment.currency.toUpperCase(),
          connectedAccountId: connectedAccountId ?? null,
        },
      });
      // The account's holder has the money, even if the maker has since moved.
      await notify([...(await peopleOf(invoice)), holder?.ownerId], key, {
        title,
        message,
        type: "ERROR",
        link: `/dashboard/invoices/${invoice.id}`,
      });
      return;
    }

    await notify([onOwnAccount ? holder?.ownerId : payeeId], key, {
      title,
      message: `A customer paid ${money} online, but no invoice of yours could take it. The invoice may have been deleted. ${where} Stripe payment ${payment.id}.`,
      type: "ERROR",
      link: "/dashboard/invoices",
    });
  } catch (error) {
    reportError(error, { stage: "invoice-payment-alert:unrecorded" });
    throw new Error(`The business could not be told about payment ${payment.id}`, { cause: error });
  }
}
