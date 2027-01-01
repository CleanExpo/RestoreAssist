/**
 * Automatic payment reminders for unpaid invoices (CRM audit fix 1, 17/12/2026).
 *
 * The PaymentReminder table and the two reminder email templates existed, but
 * nothing ever sent them. This is the sender, run once a day by the
 * invoice-reminders cron.
 *
 * Rules:
 *  - Off until the business owner switches it on
 *    (BusinessPaymentSettings.remindersEnabled, default false).
 *  - Stages: 3 days before due, on the due date, then 7, 14 and 30 days
 *    overdue. Only the stage an invoice is in today is sent; earlier stages it
 *    missed are not sent late.
 *  - Once per invoice per stage: the PaymentReminder row is claimed with a
 *    unique (invoiceId, reminderType) before the email goes, so a second run,
 *    a retry or two callers at once cannot send twice.
 *  - Paid, part-paid-to-zero, cancelled, written-off and refunded invoices are
 *    never chased: the invoice is read again just before each send.
 *  - The business's licence must be ACTIVE, TRIAL or PAST_DUE.
 *  - The business is the one that raised the invoice (getResourceTenantOwner),
 *    not the one its author works in today (RA-9211).
 *  - Only invoices of businesses with reminders on are read, page by page to
 *    the end, so other businesses' unpaid invoices can never crowd them out,
 *    and one invoice that fails does not stop the rest (RA-9211).
 *  - Days are calendar days in Australia/Sydney. The job runs at 21:00 UTC,
 *    which is already the next morning there, so the server's day would tell
 *    a client "due today" the day after (RA-9211).
 *  - Sent from the platform's verified sender with the business's name and its
 *    email as reply-to, exactly as the invoice itself was sent.
 */
import { prisma } from "@/lib/prisma";
import { OUTSTANDING_STATUSES } from "@/lib/invoice-status";
import { DEFAULT_TIME_ZONE, wallClockAt } from "@/lib/calendar/zoned-time";
import {
  generateOverdueReminderEmail,
  generateUpcomingPaymentReminderEmail,
} from "@/lib/invoices/email-templates";
import {
  getEffectiveSubscription,
  getResourceTenantOwner,
} from "@/lib/organization-credits";
import { isEmailServiceConfigured } from "@/lib/email/resolve-platform-config";
import { sendTransactionalEmail } from "@/lib/email/send-transactional";
import { getFromEmail, withEmailTimeout } from "@/lib/email";
import type { CronJobResult } from "@/lib/cron/runner";
import { readEnv } from "@/lib/env";

export type ReminderStage =
  | "BEFORE_DUE"
  | "ON_DUE_DATE"
  | "OVERDUE_1"
  | "OVERDUE_2"
  | "OVERDUE_3";

const DAY_MS = 86_400_000;
const BATCH = 200;
/** Licence states that may still chase their own clients. */
const SENDING_LICENCES = new Set(["ACTIVE", "TRIAL", "PAST_DUE"]);

/** The calendar day of an instant in Sydney, as a day count. */
function dayNumber(instant: Date): number {
  const { year, month, day } = wallClockAt(instant, DEFAULT_TIME_ZONE);
  return Date.UTC(year, month - 1, day) / DAY_MS;
}

/** Whole days from today to the due date: positive before, negative after. */
export function daysUntilDue(dueDate: Date, now: Date): number {
  return dayNumber(new Date(dueDate)) - dayNumber(now);
}

/** The reminder an invoice is due for today, or null. */
export function stageFor(daysUntil: number): ReminderStage | null {
  if (daysUntil >= 1 && daysUntil <= 3) return "BEFORE_DUE";
  if (daysUntil === 0) return "ON_DUE_DATE";
  const overdue = -daysUntil;
  if (overdue >= 30) return "OVERDUE_3";
  if (overdue >= 14) return "OVERDUE_2";
  if (overdue >= 7) return "OVERDUE_1";
  return null;
}

function isUniqueViolation(e: unknown): boolean {
  return (e as { code?: string })?.code === "P2002";
}

export interface ReminderRunOptions {
  now?: Date;
  /** Count only: claim nothing, send nothing. */
  dryRun?: boolean;
}

interface ReminderCandidate {
  id: string;
  userId: string;
  createdAt: Date;
  dueDate: Date;
  publicTokenExpiresAt: Date | null;
}

/** One page of unpaid invoices raised by people in the given businesses. */
function readPage(
  ownerIds: string[],
  now: Date,
  after: string | undefined,
): Promise<ReminderCandidate[]> {
  return prisma.invoice.findMany({
    where: {
      // Not a Prisma cursor: the last row may have been paid since, and the
      // cursor's skip would then pass over a row that still needs a reminder.
      ...(after ? { id: { gt: after } } : {}),
      user: {
        OR: [
          { id: { in: ownerIds } },
          { organization: { ownerId: { in: ownerIds } } },
        ],
      },
      status: { in: [...OUTSTANDING_STATUSES] },
      amountDue: { gt: 0 },
      // From 3 days ahead back to 45 days overdue: every stage, bounded.
      dueDate: {
        gte: new Date(now.getTime() - 46 * DAY_MS),
        lt: new Date(now.getTime() + 5 * DAY_MS),
      },
      customerEmail: { not: "" },
      publicToken: { not: null },
    },
    select: {
      id: true,
      userId: true,
      createdAt: true,
      dueDate: true,
      publicTokenExpiresAt: true,
    },
    orderBy: { id: "asc" },
    take: BATCH,
  });
}

export async function sendInvoiceReminders(
  options: ReminderRunOptions = {},
): Promise<CronJobResult> {
  const now = options.now ?? new Date();
  const stats = {
    candidates: 0,
    sent: 0,
    failed: 0,
    wouldSend: 0,
    errors: 0,
    skippedNotEnabled: 0,
    skippedLicence: 0,
    skippedAlreadySent: 0,
    skippedNoLink: 0,
  };

  if (!options.dryRun && !isEmailServiceConfigured()) {
    return { itemsProcessed: 0, metadata: { ...stats, reason: "email not configured" } };
  }

  const switchedOn = await prisma.businessPaymentSettings.findMany({
    where: { remindersEnabled: true },
    select: { userId: true },
  });
  const owners = new Set(switchedOn.map((s) => s.userId));
  if (owners.size === 0) return { itemsProcessed: 0, metadata: stats };
  const ownerIds = [...owners];

  const licences = new Map<string, boolean>();
  async function isLicensed(ownerId: string): Promise<boolean> {
    const known = licences.get(ownerId);
    if (known !== undefined) return known;
    const sub = await getEffectiveSubscription(ownerId);
    const licensed = SENDING_LICENCES.has(sub?.subscriptionStatus ?? "");
    licences.set(ownerId, licensed);
    return licensed;
  }

  let after: string | undefined;
  for (;;) {
    const page = await readPage(ownerIds, now, after);
    stats.candidates += page.length;
    for (const inv of page) {
      try {
        await remind(inv);
      } catch (e) {
        stats.errors++;
        console.error(`[invoice-reminders] invoice ${inv.id} failed:`, e);
      }
    }
    if (page.length < BATCH) break;
    after = page[page.length - 1].id;
  }

  return { itemsProcessed: stats.sent, metadata: stats };

  async function remind(inv: ReminderCandidate): Promise<void> {
    const stage = stageFor(daysUntilDue(inv.dueDate, now));
    if (!stage) return;

    const ownerId = await getResourceTenantOwner(inv.userId, inv.createdAt);
    if (!ownerId || !owners.has(ownerId)) {
      stats.skippedNotEnabled++;
      return;
    }
    if (!(await isLicensed(ownerId))) {
      stats.skippedLicence++;
      return;
    }
    if (inv.publicTokenExpiresAt && inv.publicTokenExpiresAt <= now) {
      stats.skippedNoLink++;
      return;
    }

    if (options.dryRun) {
      const existing = await prisma.paymentReminder.findUnique({
        where: { invoiceId_reminderType: { invoiceId: inv.id, reminderType: stage } },
        select: { id: true },
      });
      if (existing) stats.skippedAlreadySent++;
      else stats.wouldSend++;
      return;
    }

    // Claim before sending: the unique (invoiceId, reminderType) makes this
    // the once-only guard.
    let claimId: string;
    try {
      const claim = await prisma.paymentReminder.create({
        data: {
          invoiceId: inv.id,
          reminderType: stage,
          scheduledFor: now,
          status: "PENDING",
        },
        select: { id: true },
      });
      claimId = claim.id;
    } catch (e) {
      if (isUniqueViolation(e)) {
        stats.skippedAlreadySent++;
        return;
      }
      throw e;
    }

    // Read again just before sending: it may have been paid or voided since.
    const fresh = await prisma.invoice.findUnique({
      where: { id: inv.id },
      select: {
        status: true,
        amountDue: true,
        dueDate: true,
        invoiceNumber: true,
        customerName: true,
        customerEmail: true,
        publicToken: true,
        publicTokenExpiresAt: true,
        user: {
          select: {
            name: true,
            email: true,
            businessName: true,
            businessEmail: true,
            businessPhone: true,
            organizationId: true,
          },
        },
      },
    });
    if (
      !fresh ||
      !fresh.publicToken ||
      (fresh.publicTokenExpiresAt && fresh.publicTokenExpiresAt <= now) ||
      fresh.amountDue <= 0 ||
      !(OUTSTANDING_STATUSES as readonly string[]).includes(fresh.status)
    ) {
      await prisma.paymentReminder.update({
        where: { id: claimId },
        data: { status: "CANCELLED" },
      });
      return;
    }

    const businessName =
      fresh.user.businessName || fresh.user.name || "RestoreAssist";
    const appUrl = readEnv("NEXT_PUBLIC_APP_URL") || "https://restoreassist.app";
    const base = {
      invoiceNumber: fresh.invoiceNumber,
      dueDate: fresh.dueDate,
      amountDue: fresh.amountDue,
      customerName: fresh.customerName,
      publicToken: fresh.publicToken,
      businessName,
      businessEmail: fresh.user.businessEmail || undefined,
      businessPhone: fresh.user.businessPhone || undefined,
      appUrl,
    };
    const days = daysUntilDue(fresh.dueDate, now);
    const html =
      stage === "BEFORE_DUE" || stage === "ON_DUE_DATE"
        ? generateUpcomingPaymentReminderEmail({ ...base, daysUntilDue: Math.max(0, days) })
        : generateOverdueReminderEmail({ ...base, daysOverdue: -days });
    const subject =
      stage === "BEFORE_DUE"
        ? `Invoice ${fresh.invoiceNumber} from ${businessName} is due soon`
        : stage === "ON_DUE_DATE"
          ? `Invoice ${fresh.invoiceNumber} from ${businessName} is due today`
          : `Invoice ${fresh.invoiceNumber} from ${businessName} is overdue`;
    const replyTo = fresh.user.businessEmail || fresh.user.email || undefined;

    let ok = false;
    try {
      const sent = await withEmailTimeout(
        sendTransactionalEmail({
          from: getFromEmail(),
          to: fresh.customerEmail,
          subject,
          html,
          organizationId: fresh.user.organizationId,
          ...(replyTo ? { replyTo } : {}),
        }),
      );
      ok = !sent.error;
    } catch (e) {
      console.error(`[invoice-reminders] send failed for ${inv.id}:`, e);
    }

    await prisma.paymentReminder.update({
      where: { id: claimId },
      data: ok ? { status: "SENT", sentAt: new Date() } : { status: "FAILED" },
    });
    if (ok) stats.sent++;
    else stats.failed++;
  }
}
