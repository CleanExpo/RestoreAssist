/**
 * Customer emails that did not arrive (founder 17/12/2026, gap sweep item 10).
 *
 * Before this, a report, invoice or reminder email could bounce and nobody
 * would know: the provider accepted it, the app recorded "sent", and the
 * customer never saw it. A bounce now:
 *   - marks the EmailAudit (report) or InvoiceEmail (invoice) row failed,
 *     with the provider's reason, found by the provider message id;
 *   - writes an audit row (REPORT_EMAIL_FAILED / invoice "email_bounced");
 *   - is listed for the owner on the business email settings page.
 *
 * Limit: an email sent through the business's own Google or Microsoft mailbox
 * bounces back to that mailbox's inbox, where the business sees it. RestoreAssist
 * holds a send-only permission and cannot read the inbox, so those bounces are
 * not recorded here.
 */

import { prisma } from "@/lib/prisma";
import { REPORT_EMAIL_FAILED_ACTION } from "@/lib/lifecycle/report-delivery";

export type DeliveryFailureEvent = "bounce" | "reject" | "spam" | "suspension";

const FAILURE_EVENTS: ReadonlySet<string> = new Set([
  "bounce",
  "reject",
  "spam",
  "suspension",
]);

export function isDeliveryFailureEvent(
  event: unknown,
): event is DeliveryFailureEvent {
  return typeof event === "string" && FAILURE_EVENTS.has(event);
}

const MAX_REASON = 300;

function trimReason(event: DeliveryFailureEvent, reason: string | null): string {
  const base = (reason ?? "").replace(/\s+/g, " ").trim();
  const label =
    event === "spam"
      ? "Marked as spam by the recipient"
      : event === "reject"
        ? "Rejected before sending"
        : event === "suspension"
          ? "Sending suspended by the email provider"
          : "Bounced";
  const text = base ? `${label}: ${base}` : label;
  return text.slice(0, MAX_REASON);
}

export interface DeliveryFailureInput {
  providerMessageId: string;
  event: DeliveryFailureEvent;
  reason: string | null;
  occurredAt?: Date;
}

/**
 * Record one failed delivery. Idempotent: a repeated webhook for the same
 * message changes nothing (the update only matches rows not yet failed).
 * Returns how many report and invoice emails were marked.
 */
export async function recordDeliveryFailure(
  input: DeliveryFailureInput,
): Promise<{ reports: number; invoices: number }> {
  const id = input.providerMessageId.trim();
  if (!id) return { reports: 0, invoices: 0 };
  const at = input.occurredAt ?? new Date();
  const reason = trimReason(input.event, input.reason);

  const reportRows = await prisma.emailAudit.findMany({
    where: { providerMessageId: id, failedAt: null },
    select: { id: true, reportId: true, userId: true },
    take: 10,
  });
  let reports = 0;
  for (const row of reportRows) {
    const marked = await prisma.emailAudit.updateMany({
      where: { id: row.id, failedAt: null },
      data: { failedAt: at, failureReason: reason },
    });
    if (marked.count === 0) continue;
    reports += 1;
    const inspection = await prisma.inspection.findFirst({
      where: { reportId: row.reportId },
      select: { id: true },
    });
    if (inspection) {
      await prisma.auditLog.create({
        data: {
          inspectionId: inspection.id,
          userId: row.userId,
          action: REPORT_EMAIL_FAILED_ACTION,
          entityType: "Report",
          entityId: row.reportId,
          changes: JSON.stringify({
            channel: "email",
            emailAuditId: row.id,
            providerMessageId: id,
            event: input.event,
            reason,
          }),
        },
      });
    }
  }

  const invoiceRows = await prisma.invoiceEmail.findMany({
    where: { resendEmailId: id, bouncedAt: null },
    select: { id: true, invoiceId: true },
    take: 10,
  });
  let invoices = 0;
  for (const row of invoiceRows) {
    const marked = await prisma.invoiceEmail.updateMany({
      where: { id: row.id, bouncedAt: null },
      data: { bouncedAt: at, bounceReason: reason },
    });
    if (marked.count === 0) continue;
    invoices += 1;
    await prisma.invoiceAuditLog.create({
      data: {
        invoiceId: row.invoiceId,
        action: "email_bounced",
        description: reason,
      },
    });
  }

  return { reports, invoices };
}

export interface DeliveryFailureView {
  kind: "report" | "invoice";
  recordId: string;
  recipient: string;
  reason: string | null;
  failedAt: Date;
}

/**
 * The business's recent failed customer emails, newest first, for the owner.
 * Scoped by the organisation of the user who sent each one.
 */
export async function listRecentDeliveryFailures(
  organizationId: string,
  limit = 20,
): Promise<DeliveryFailureView[]> {
  if (typeof organizationId !== "string" || organizationId.trim() === "") {
    return [];
  }
  const take = Math.min(Math.max(limit, 1), 50);
  const [reportRows, invoiceRows] = await Promise.all([
    prisma.emailAudit.findMany({
      where: { failedAt: { not: null }, user: { organizationId } },
      select: {
        reportId: true,
        recipient: true,
        failureReason: true,
        failedAt: true,
      },
      orderBy: { failedAt: "desc" },
      take,
    }),
    prisma.invoiceEmail.findMany({
      where: {
        bouncedAt: { not: null },
        invoice: { user: { organizationId } },
      },
      select: {
        invoiceId: true,
        recipientEmail: true,
        bounceReason: true,
        bouncedAt: true,
      },
      orderBy: { bouncedAt: "desc" },
      take,
    }),
  ]);

  const views: DeliveryFailureView[] = [
    ...reportRows.map((r) => ({
      kind: "report" as const,
      recordId: r.reportId,
      recipient: r.recipient,
      reason: r.failureReason ?? null,
      failedAt: r.failedAt as Date,
    })),
    ...invoiceRows.map((r) => ({
      kind: "invoice" as const,
      recordId: r.invoiceId,
      recipient: r.recipientEmail,
      reason: r.bounceReason ?? null,
      failedAt: r.bouncedAt as Date,
    })),
  ];
  views.sort((a, b) => b.failedAt.getTime() - a.failedAt.getTime());
  return views.slice(0, take);
}
