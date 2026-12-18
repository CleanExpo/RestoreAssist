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
 *  - Sent from the platform's verified sender with the business's name and its
 *    email as reply-to, exactly as the invoice itself was sent.
 */
import { prisma } from "@/lib/prisma";
import { OUTSTANDING_STATUSES, startOfDay } from "@/lib/invoice-status";
import {
  generateOverdueReminderEmail,
  generateUpcomingPaymentReminderEmail,
} from "@/lib/invoices/email-templates";
import { getEffectiveSubscription } from "@/lib/organization-credits";
import { paymentSettingsOwnerId } from "@/lib/invoices/payment-settings";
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

/** Whole days from today to the due date: positive before, negative after. */
export function daysUntilDue(dueDate: Date, now: Date): number {
  return Math.round(
    (startOfDay(new Date(dueDate)).getTime() - startOfDay(now).getTime()) / DAY_MS,
  );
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

export async function sendInvoiceReminders(
  options: ReminderRunOptions = {},
): Promise<CronJobResult> {
  const now = options.now ?? new Date();
  const stats = {
    candidates: 0,
    sent: 0,
    failed: 0,
    wouldSend: 0,
    skippedNotEnabled: 0,
    skippedLicence: 0,
    skippedAlreadySent: 0,
    skippedNoLink: 0,
  };

  if (!options.dryRun && !isEmailServiceConfigured()) {
    return { itemsProcessed: 0, metadata: { ...stats, reason: "email not configured" } };
  }

  const today = startOfDay(now);
  const invoices = await prisma.invoice.findMany({
    where: {
      status: { in: [...OUTSTANDING_STATUSES] },
      amountDue: { gt: 0 },
      // From 3 days ahead back to 45 days overdue: every stage, bounded.
      dueDate: {
        gte: new Date(today.getTime() - 45 * DAY_MS),
        lt: new Date(today.getTime() + 4 * DAY_MS),
      },
      customerEmail: { not: "" },
      publicToken: { not: null },
    },
    select: {
      id: true,
      userId: true,
      invoiceNumber: true,
      dueDate: true,
      customerEmail: true,
      publicTokenExpiresAt: true,
    },
    orderBy: { dueDate: "asc" },
    take: BATCH,
  });
  stats.candidates = invoices.length;

  const ownerCache = new Map<string, { enabled: boolean; licensed: boolean }>();
  async function ownerAllows(userId: string) {
    const cached = ownerCache.get(userId);
    if (cached) return cached;
    const ownerId = await paymentSettingsOwnerId(userId);
    const settings = await prisma.businessPaymentSettings.findUnique({
      where: { userId: ownerId },
      select: { remindersEnabled: true },
    });
    const sub = settings?.remindersEnabled
      ? await getEffectiveSubscription(userId)
      : null;
    const verdict = {
      enabled: Boolean(settings?.remindersEnabled),
      licensed: SENDING_LICENCES.has(sub?.subscriptionStatus ?? ""),
    };
    ownerCache.set(userId, verdict);
    return verdict;
  }

  for (const inv of invoices) {
    const stage = stageFor(daysUntilDue(inv.dueDate, now));
    if (!stage) continue;

    const owner = await ownerAllows(inv.userId);
    if (!owner.enabled) {
      stats.skippedNotEnabled++;
      continue;
    }
    if (!owner.licensed) {
      stats.skippedLicence++;
      continue;
    }
    if (inv.publicTokenExpiresAt && inv.publicTokenExpiresAt <= now) {
      stats.skippedNoLink++;
      continue;
    }

    if (options.dryRun) {
      const existing = await prisma.paymentReminder.findUnique({
        where: { invoiceId_reminderType: { invoiceId: inv.id, reminderType: stage } },
        select: { id: true },
      });
      if (existing) stats.skippedAlreadySent++;
      else stats.wouldSend++;
      continue;
    }

    // Claim before sending: the unique (invoiceId, reminderType) makes this
    // the once-only guard.
    let claimId: string;
    try {
      const claim = await prisma.paymentReminder.create({
        data: {
          invoiceId: inv.id,
          reminderType: stage,
          scheduledFor: today,
          status: "PENDING",
        },
        select: { id: true },
      });
      claimId = claim.id;
    } catch (e) {
      if (isUniqueViolation(e)) {
        stats.skippedAlreadySent++;
        continue;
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
      fresh.amountDue <= 0 ||
      !(OUTSTANDING_STATUSES as readonly string[]).includes(fresh.status)
    ) {
      await prisma.paymentReminder.update({
        where: { id: claimId },
        data: { status: "CANCELLED" },
      });
      continue;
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

  return { itemsProcessed: stats.sent, metadata: stats };
}
