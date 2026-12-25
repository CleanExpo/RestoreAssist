/**
 * Opens the Stripe Checkout session for an invoice, and keeps it the only one
 * that can be paid.
 *
 * Two sessions for one invoice would let a homeowner pay twice: once from the
 * link staff opened, once from their own. Both checkout routes come through
 * here. Earlier sessions are found from the `checkout_created` audit rows both
 * routes write, so no extra column is needed, and Stripe is asked for the
 * current state of each. An open one is reused when it is the same checkout and
 * closed when it is not. A payment already under way stops a new session.
 *
 * Two requests at the same moment can both miss the other's session. Each
 * writes its audit row and then looks again, so at least the later one sees
 * both, and every request picks the same one to keep. Anything that cannot be
 * checked or closed means no link is handed out.
 *
 * A session also must not outlive the balance it was opened for, because the
 * webhook cannot record a payment the invoice no longer expects. Everything
 * that changes an invoice's status or amounts calls closeStaleCheckouts after
 * saving (lib/invoices/__tests__/invoice-writers.guard.test.ts finds any that
 * does not), and a session lives about half an hour, so a missed close is short.
 */
import type { Prisma } from "@prisma/client";
import type Stripe from "stripe";
import { isChargeable } from "@/lib/invoices/chargeable";
import { withAppliedCredit } from "@/lib/invoices/credit-evidence";
import { raiseCheckoutNotClosed } from "@/lib/invoices/payment-alerts";
import { reportError } from "@/lib/observability";
import { prisma } from "@/lib/prisma";
import { stripe as platformStripe } from "@/lib/stripe";

const ACTION = "checkout_created";
/** Stripe allows 30 minutes at least; the extra one is for clocks and the request. */
const SESSION_LIFE_S = 31 * 60;
/**
 * Sessions opened before SESSION_LIFE_S existed last 24 hours; the hour on top
 * is for clock drift.
 */
const CAN_STILL_BE_OPEN_MS = 25 * 60 * 60 * 1000;
/** Do not hand out a session about to close while the customer is typing. */
const MIN_TIME_LEFT_S = 10 * 60;
const MAX_EARLIER_SESSIONS = 50;
/** Staff are waiting on the change they made, not on Stripe. */
const QUICK = { timeout: 4_000, maxNetworkRetries: 0 } as const;

const BUSY =
  "Another payment page was opened for this invoice at the same time. Please try again.";
const CHANGED = "This invoice has just changed. Please refresh the page and check what is owing.";
const UNDER_WAY =
  "A payment for this invoice is already being processed. Please do not pay again. Contact the business if the invoice still shows as owing.";

type CheckoutClient = {
  checkout: { sessions: Pick<Stripe["checkout"]["sessions"], "create" | "retrieve" | "expire"> };
};

export interface OpenInvoiceCheckoutInput {
  /** Passed in so each route still imports lib/stripe, which the iOS purchase check looks for. */
  stripe: CheckoutClient;
  stripeAccountId: string;
  invoice: { id: string; amountDue: number; currency: string };
  params: Stripe.Checkout.SessionCreateParams;
  audit: { userId: string | null; description: string; metadata?: Prisma.InputJsonObject };
}

export type OpenInvoiceCheckoutResult =
  | { ok: true; sessionId: string; url: string | null }
  | { ok: false; message: string };

interface EarlierSession {
  rowId: string;
  createdAt: Date;
  sessionId: string;
  stripeAccountId: string;
  /** What the session charges, when its row says. */
  amount?: number;
}

async function earlierSessions(invoiceId: string, since?: Date): Promise<EarlierSession[]> {
  const rows = await prisma.invoiceAuditLog.findMany({
    where: { invoiceId, action: ACTION, ...(since ? { createdAt: { gt: since } } : {}) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: MAX_EARLIER_SESSIONS,
    select: { id: true, createdAt: true, metadata: true },
  });
  return rows.flatMap((row) => {
    const metadata = row.metadata as Record<string, unknown> | null;
    const { sessionId, connectedAccountId, amount } = metadata ?? {};
    // Rows from before payments went to the business's own account name none.
    if (typeof sessionId !== "string" || typeof connectedAccountId !== "string") return [];
    return [
      {
        rowId: row.id,
        createdAt: row.createdAt,
        sessionId,
        stripeAccountId: connectedAccountId,
        ...(typeof amount === "number" ? { amount } : {}),
      },
    ];
  });
}

type SessionState =
  | { kind: "closed" }
  | { kind: "open"; session: Stripe.Checkout.Session }
  | { kind: "under-way" };

async function stateOf(
  stripe: CheckoutClient,
  earlier: EarlierSession,
  options: Stripe.RequestOptions = {},
): Promise<SessionState> {
  let session: Stripe.Checkout.Session;
  try {
    session = await stripe.checkout.sessions.retrieve(
      earlier.sessionId,
      { expand: ["payment_intent.latest_charge"] },
      { ...options, stripeAccount: earlier.stripeAccountId },
    );
  } catch (error) {
    // Too old to be open, and no longer readable (for example the business
    // disconnected that account): it must not block payment for good.
    if (Date.now() - earlier.createdAt.getTime() > CAN_STILL_BE_OPEN_MS) return { kind: "closed" };
    throw error;
  }
  if (session.status === "open") return { kind: "open", session };
  if (session.status === "expired") return { kind: "closed" };

  const payment = session.payment_intent;
  if (!payment || typeof payment === "string") return { kind: "under-way" };
  if (payment.status === "canceled" || payment.status === "requires_payment_method") {
    return { kind: "closed" };
  }
  const charge = payment.latest_charge;
  if (charge && typeof charge !== "string" && charge.refunded) return { kind: "closed" };
  const recorded = await prisma.invoicePayment.findUnique({
    where: { stripePaymentIntentId: payment.id },
    select: { id: true },
  });
  return recorded ? { kind: "closed" } : { kind: "under-way" };
}

/** True once the session can no longer be paid. Another request may have closed it first. */
async function close(stripe: CheckoutClient, earlier: EarlierSession): Promise<boolean> {
  try {
    await stripe.checkout.sessions.expire(earlier.sessionId, {}, { stripeAccount: earlier.stripeAccountId });
    return true;
  } catch {
    return (await stateOf(stripe, earlier)).kind === "closed";
  }
}

/** The same checkout: same account, amount, customer, invoice and way back. */
function isSameCheckout(
  session: Stripe.Checkout.Session,
  earlier: EarlierSession,
  input: OpenInvoiceCheckoutInput,
): boolean {
  const { params, invoice, stripeAccountId } = input;
  return (
    earlier.stripeAccountId === stripeAccountId &&
    Boolean(session.url) &&
    session.amount_total === invoice.amountDue &&
    session.currency === invoice.currency.toLowerCase() &&
    session.success_url === params.success_url &&
    session.customer_email === params.customer_email &&
    session.metadata?.invoiceNumber === params.metadata?.invoiceNumber &&
    session.metadata?.userId === params.metadata?.userId &&
    session.expires_at - Date.now() / 1000 > MIN_TIME_LEFT_S
  );
}

/** Whether the invoice can still be charged exactly the amount given. */
async function stillOwes(invoice: { id: string; amountDue: number }): Promise<boolean> {
  const now = await prisma.invoice.findUnique({
    where: { id: invoice.id },
    select: { id: true, status: true, totalIncGST: true, amountPaid: true, amountDue: true },
  });
  return now !== null && isChargeable(await withAppliedCredit(prisma, now)) && now.amountDue === invoice.amountDue;
}

export async function openInvoiceCheckout(
  input: OpenInvoiceCheckoutInput,
): Promise<OpenInvoiceCheckoutResult> {
  const { stripe, stripeAccountId, invoice, params, audit } = input;

  const before = await earlierSessions(invoice.id);
  const open: { earlier: EarlierSession; session: Stripe.Checkout.Session }[] = [];
  for (const earlier of before) {
    const state = await stateOf(stripe, earlier);
    if (state.kind === "under-way") return { ok: false, message: UNDER_WAY };
    if (state.kind === "open") open.push({ earlier, session: state.session });
  }
  // `before` is newest first, so the newest matching session is the one kept.
  const reuse = open.find((o) => isSameCheckout(o.session, o.earlier, input));
  for (const o of open) {
    if (o !== reuse && !(await close(stripe, o.earlier))) return { ok: false, message: UNDER_WAY };
  }
  if (reuse) return { ok: true, sessionId: reuse.session.id, url: reuse.session.url };

  // A payment may have been recorded since the route read the invoice: the
  // checks above would then call its session finished.
  if (!(await stillOwes(invoice))) return { ok: false, message: CHANGED };

  const created = await stripe.checkout.sessions.create(
    { ...params, expires_at: Math.floor(Date.now() / 1000) + SESSION_LIFE_S },
    { stripeAccount: stripeAccountId },
  );
  const mine = { sessionId: created.id, stripeAccountId, createdAt: new Date(), rowId: "" };

  let after: EarlierSession[];
  let unchanged: boolean;
  try {
    await prisma.invoiceAuditLog.create({
      data: {
        invoiceId: invoice.id,
        userId: audit.userId,
        action: ACTION,
        description: audit.description,
        metadata: {
          ...audit.metadata,
          sessionId: created.id,
          amount: invoice.amountDue,
          connectedAccountId: stripeAccountId,
        },
      },
    });
    after = await earlierSessions(invoice.id);
    // Whoever changed the invoice before that row existed could not find this
    // session to close it. Anyone changing it from here on can.
    unchanged = await stillOwes(invoice);
  } catch (error) {
    // Without its row, a later request could not find this session to close it.
    await close(stripe, mine);
    throw error;
  }

  if (!unchanged) {
    await close(stripe, mine);
    return { ok: false, message: CHANGED };
  }

  const handled = new Set(before.map((e) => e.sessionId));
  const contenders = after.filter((e) => !handled.has(e.sessionId));
  // Newest first, and the same order for every request that looks.
  const keep = contenders[0]?.sessionId ?? created.id;
  for (const contender of contenders) {
    if (contender.sessionId === keep) continue;
    if (!(await close(stripe, contender))) {
      // It is being paid, so this request's own session must not stay open.
      await close(stripe, mine);
      return { ok: false, message: UNDER_WAY };
    }
  }
  if (keep !== created.id) return { ok: false, message: BUSY };
  return { ok: true, sessionId: created.id, url: created.url };
}

/**
 * Close every open session that no longer matches what the invoice owes. Call
 * it after saving any change to an invoice's status or amounts, outside the
 * transaction, and before deleting an invoice (the delete takes the rows that
 * say which sessions exist). It decides for itself: a session still right for
 * the balance is left alone.
 *
 * Never throws and waits only briefly. What staff did is already saved and must
 * stand, so a session that cannot be closed is raised with the business.
 */
export async function closeStaleCheckouts(invoiceId: string): Promise<void> {
  try {
    const sessions = await earlierSessions(
      invoiceId,
      new Date(Date.now() - CAN_STILL_BE_OPEN_MS),
    );
    const invoice = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      select: {
        id: true,
        userId: true,
        invoiceNumber: true,
        status: true,
        totalIncGST: true,
        amountPaid: true,
        amountDue: true,
        workspace: { select: { ownerId: true } },
      },
    });
    if (!invoice) return;
    const chargeable = isChargeable(await withAppliedCredit(prisma, invoice));

    await Promise.all(
      sessions
        .filter((s) => !chargeable || s.amount !== invoice.amountDue)
        .map(async (s) => {
          try {
            await platformStripe.checkout.sessions.expire(
              s.sessionId,
              {},
              { ...QUICK, stripeAccount: s.stripeAccountId },
            );
            return;
          } catch {
            // Stripe refuses to expire a session that has ended: ask which.
          }
          const state = await stateOf(platformStripe, s, QUICK).catch(() => null);
          if (state?.kind === "closed") return;
          await raiseCheckoutNotClosed(
            invoice,
            s.sessionId,
            state?.kind === "under-way" ? "under-way" : "unreachable",
          );
        }),
    );
  } catch (error) {
    reportError(error, { stage: "invoice-checkout:close-stale", invoiceId });
  }
}
