/**
 * Business owner agent tools — the CRM view of the business, read-only.
 *
 * Scope: every query is filtered by `resolveTotalsReach`, the dashboard-totals
 * reach. It never spans tenants: a platform support operator is held to their
 * own organisation here, so no figure the owner agent sees can include another
 * business. Money reads use the "read-financial" intent, jobs and reports use
 * "read". The reach is computed once per call by the dispatcher from the
 * DB-validated caller and passed in; no tool reads an id from the model.
 *
 * Bounded: lists take at most OWNER_LIST_LIMIT rows; totals use count/aggregate.
 * Personal details are kept to what an owner needs to act: job and invoice
 * numbers, the customer name on an unpaid invoice, amounts and ages. No email
 * addresses or phone numbers.
 */

import { prisma } from "@/lib/prisma";
import { INACTIVE_INSPECTION_STATUSES } from "@/lib/inspections/active-status";
import { REPORT_DELIVERY_EVIDENCE_ACTIONS } from "@/lib/lifecycle/report-delivery";
import { billingTimeZone } from "@/lib/invoices/billing-day";
import { dayKept } from "@/lib/invoices/written-day";
import { dayIn, startOfDayIn } from "@/lib/locale/zoned-day";
import type { OfficeToolContext, OfficeToolResult } from "./types";

export const OWNER_LIST_LIMIT = 20;
/** A job with no change for this long is reported as stalled. */
export const STALLED_AFTER_DAYS = 5;
/** A report still in draft or pending for this long needs a follow-up. */
export const REPORT_FOLLOW_UP_AFTER_DAYS = 3;
/** A finished report not sent after this long needs chasing. */
export const REPORT_SEND_AFTER_DAYS = 2;
/** Finished reports checked for a sent record, most recent first. */
export const REPORT_SENT_CHECK_LIMIT = 200;
/** Invoices checked against Xero sync records, newest first. */
export const XERO_CHECK_LIMIT = 200;

const DAY_MS = 86_400_000;

/** Filters handed in by the dispatcher. Each is pre-wrapped in AND. */
export interface OwnerReach {
  /** Inspections and reports, "read" intent. */
  jobs: object;
  /** Invoices and quote money, "read-financial" intent. */
  money: object;
}

type OwnerTool = (
  ctx: OfficeToolContext,
  reach: OwnerReach,
) => Promise<OfficeToolResult>;

function nowOf(ctx: OfficeToolContext): Date {
  return ctx.now ?? new Date();
}

function daysSince(date: Date, now: Date): number {
  return Math.max(0, Math.floor((now.getTime() - date.getTime()) / DAY_MS));
}

/** Cents to dollars, two places. Amounts stay in the invoice's own currency. */
function dollars(cents: number): number {
  return Math.round(cents) / 100;
}

const ACTIVE_JOB = { status: { notIn: [...INACTIVE_INSPECTION_STATUSES] } };

/** Open jobs, counted by stage. */
export const getJobsByStage: OwnerTool = async (_ctx, reach) => {
  const groups = await prisma.inspection.groupBy({
    by: ["status"],
    where: { AND: [reach.jobs, ACTIVE_JOB] },
    _count: { _all: true },
  });
  const byStage = Object.fromEntries(
    groups.map((g) => [g.status, g._count._all]),
  );
  const total = groups.reduce((sum, g) => sum + g._count._all, 0);
  return { tool: "get_jobs_by_stage", facts: { openJobs: total, byStage } };
};

/** Open jobs with no change for STALLED_AFTER_DAYS or more, oldest first. */
export const getStalledJobs: OwnerTool = async (ctx, reach) => {
  const now = nowOf(ctx);
  const cutoff = new Date(now.getTime() - STALLED_AFTER_DAYS * DAY_MS);
  const where = {
    AND: [reach.jobs, ACTIVE_JOB, { updatedAt: { lt: cutoff } }],
  };
  const [count, rows] = await Promise.all([
    prisma.inspection.count({ where }),
    prisma.inspection.findMany({
      where,
      orderBy: { updatedAt: "asc" },
      take: OWNER_LIST_LIMIT,
      select: { inspectionNumber: true, status: true, updatedAt: true },
    }),
  ]);
  return {
    tool: "get_stalled_jobs",
    facts: {
      stalledAfterDays: STALLED_AFTER_DAYS,
      count,
      jobs: rows.map((r) => ({
        jobNumber: r.inspectionNumber,
        stage: r.status,
        daysSinceChange: daysSince(r.updatedAt, now),
      })),
    },
  };
};

/** Quotes sent to the customer and not yet approved or declined. */
export const getQuotesAwaitingApproval: OwnerTool = async (ctx, reach) => {
  const now = nowOf(ctx);
  const where = {
    AND: [
      { report: reach.money },
      { status: { in: ["SENT", "CLIENT_REVIEW"] as ("SENT" | "CLIENT_REVIEW")[] } },
    ],
  };
  const [count, rows] = await Promise.all([
    prisma.estimate.count({ where }),
    prisma.estimate.findMany({
      where,
      orderBy: { updatedAt: "asc" },
      take: OWNER_LIST_LIMIT,
      select: {
        status: true,
        totalIncGST: true,
        updatedAt: true,
        report: { select: { title: true } },
      },
    }),
  ]);
  return {
    tool: "get_quotes_awaiting_approval",
    facts: {
      count,
      quotes: rows.map((r) => ({
        job: r.report?.title ?? null,
        stage: r.status === "SENT" ? "sent, not opened" : "customer reviewing",
        totalIncGst: r.totalIncGST ?? null,
        daysWaiting: daysSince(r.updatedAt, now),
      })),
    },
  };
};

const UNPAID_STATUSES = ["SENT", "VIEWED", "PARTIALLY_PAID", "OVERDUE"] as const;

/** Unpaid invoices, and which of them are past their due date. */
export const getUnpaidInvoices: OwnerTool = async (ctx, reach) => {
  const now = nowOf(ctx);
  const unpaid = {
    AND: [reach.money, { status: { in: [...UNPAID_STATUSES] } }, { amountDue: { gt: 0 } }],
  };
  // Late once the day it was due has gone by where the business is.
  const timeZone = await billingTimeZone(ctx.userId);
  const today = dayIn(now, timeZone);
  const overdue = { AND: [unpaid, { dueDate: { lt: startOfDayIn(today, timeZone) } }] };
  const [totals, overdueTotals, rows] = await Promise.all([
    prisma.invoice.groupBy({
      by: ["currency"],
      where: unpaid,
      _count: { _all: true },
      _sum: { amountDue: true },
    }),
    prisma.invoice.groupBy({
      by: ["currency"],
      where: overdue,
      _count: { _all: true },
      _sum: { amountDue: true },
    }),
    prisma.invoice.findMany({
      where: overdue,
      orderBy: { dueDate: "asc" },
      take: OWNER_LIST_LIMIT,
      select: {
        invoiceNumber: true,
        customerName: true,
        amountDue: true,
        currency: true,
        dueDate: true,
      },
    }),
  ]);
  const sum = (
    groups: { currency: string; _count: { _all: number }; _sum: { amountDue: number | null } }[],
  ) =>
    groups.map((g) => ({
      currency: g.currency,
      count: g._count._all,
      amountDue: dollars(g._sum.amountDue ?? 0),
    }));
  return {
    tool: "get_unpaid_invoices",
    facts: {
      unpaid: sum(totals),
      overdue: sum(overdueTotals),
      oldestOverdue: rows.map((r) => ({
        invoiceNumber: r.invoiceNumber,
        customer: r.customerName,
        amountDue: dollars(r.amountDue),
        currency: r.currency,
        daysOverdue: daysSince(dayKept(r.dueDate, timeZone), new Date(`${today}T00:00:00Z`)),
      })),
    },
  };
};

/** Payment reminders that were due to go out and have not. */
export const getInvoiceFollowUpsDue: OwnerTool = async (ctx, reach) => {
  const now = nowOf(ctx);
  const due = {
    AND: [
      { invoice: reach.money },
      { status: "PENDING" as const, scheduledFor: { lte: now } },
    ],
  };
  const failed = {
    AND: [{ invoice: reach.money }, { status: "FAILED" as const }],
  };
  const [dueCount, failedCount, rows] = await Promise.all([
    prisma.paymentReminder.count({ where: due }),
    prisma.paymentReminder.count({ where: failed }),
    prisma.paymentReminder.findMany({
      where: due,
      orderBy: { scheduledFor: "asc" },
      take: OWNER_LIST_LIMIT,
      select: {
        reminderType: true,
        scheduledFor: true,
        invoice: { select: { invoiceNumber: true, customerName: true } },
      },
    }),
  ]);
  return {
    tool: "get_invoice_follow_ups_due",
    facts: {
      due: dueCount,
      failedToSend: failedCount,
      reminders: rows.map((r) => ({
        invoiceNumber: r.invoice.invoiceNumber,
        customer: r.invoice.customerName,
        reminder: r.reminderType,
        daysLate: daysSince(r.scheduledFor, now),
      })),
    },
  };
};

/** Reports still in draft or pending after REPORT_FOLLOW_UP_AFTER_DAYS. */
export const getReportFollowUps: OwnerTool = async (ctx, reach) => {
  const now = nowOf(ctx);
  const cutoff = new Date(now.getTime() - REPORT_FOLLOW_UP_AFTER_DAYS * DAY_MS);
  const where = {
    AND: [
      reach.jobs,
      { status: { in: ["DRAFT", "PENDING"] as ("DRAFT" | "PENDING")[] } },
      { updatedAt: { lt: cutoff } },
    ],
  };
  const [count, rows] = await Promise.all([
    prisma.report.count({ where }),
    prisma.report.findMany({
      where,
      orderBy: { updatedAt: "asc" },
      take: OWNER_LIST_LIMIT,
      select: { title: true, status: true, updatedAt: true },
    }),
  ]);
  return {
    tool: "get_report_follow_ups",
    facts: {
      followUpAfterDays: REPORT_FOLLOW_UP_AFTER_DAYS,
      count,
      reports: rows.map((r) => ({
        report: r.title,
        stage: r.status,
        daysSinceChange: daysSince(r.updatedAt, now),
      })),
    },
  };
};

/**
 * Finished reports with no record of being sent, REPORT_SEND_AFTER_DAYS after
 * they were finished. "Sent" is the same evidence Close Job reads: an AuditLog
 * REPORT_SENT (emailed to the client from RestoreAssist) or REPORT_DELIVERED
 * row on the report. A generated insurer link is not evidence of delivery.
 *
 * AuditLog rows are looked up only by the ids of reports already read through
 * the caller's reach, so no other business's rows can be counted.
 */
export const getReportsNotSent: OwnerTool = async (ctx, reach) => {
  const now = nowOf(ctx);
  const cutoff = new Date(now.getTime() - REPORT_SEND_AFTER_DAYS * DAY_MS);
  const finished = await prisma.report.findMany({
    where: {
      AND: [reach.jobs, { status: "COMPLETED" as const }, { updatedAt: { lt: cutoff } }],
    },
    orderBy: { updatedAt: "desc" },
    take: REPORT_SENT_CHECK_LIMIT,
    select: { id: true, title: true, updatedAt: true },
  });
  const ids = finished.map((r) => r.id);
  const sentRows =
    ids.length === 0
      ? []
      : await prisma.auditLog.findMany({
          where: {
            entityType: "Report",
            entityId: { in: ids },
            action: { in: [...REPORT_DELIVERY_EVIDENCE_ACTIONS] },
          },
          take: ids.length * 4,
          select: { entityId: true },
        });
  const sent = new Set(sentRows.map((r) => r.entityId));
  const notSent = finished.filter((r) => !sent.has(r.id));
  return {
    tool: "get_reports_not_sent",
    facts: {
      sendAfterDays: REPORT_SEND_AFTER_DAYS,
      finishedReportsChecked: finished.length,
      sent: finished.length - notSent.length,
      notSent: notSent.length,
      reports: notSent
        .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())
        .slice(0, OWNER_LIST_LIMIT)
        .map((r) => ({ report: r.title, daysSinceFinished: daysSince(r.updatedAt, now) })),
    },
    gaps: [
      "Only reports emailed to the customer from RestoreAssist count as sent. Sharing an insurer link, emailing from the business's own account, or printing is not recorded as sending.",
      `Days since finished is measured from the report's last change. At most the ${REPORT_SENT_CHECK_LIMIT} most recently finished reports are checked.`,
    ],
  };
};

/**
 * Jobs where work has started (attendance or make-safe recorded) and no
 * authority form is fully signed.
 */
export const getAuthorityFormsMissing: OwnerTool = async (_ctx, reach) => {
  const where = {
    AND: [
      reach.jobs,
      {
        OR: [
          { technicianAttendanceDate: { not: null } },
          { phase1StartDate: { not: null } },
        ],
      },
      { authorityForms: { none: { status: "COMPLETED" as const } } },
    ],
  };
  const [count, rows] = await Promise.all([
    prisma.report.count({ where }),
    prisma.report.findMany({
      where,
      orderBy: { updatedAt: "asc" },
      take: OWNER_LIST_LIMIT,
      select: {
        title: true,
        authorityForms: {
          select: { status: true },
          take: 5,
        },
      },
    }),
  ]);
  return {
    tool: "get_authority_forms_missing",
    facts: {
      count,
      jobs: rows.map((r) => ({
        job: r.title,
        formState:
          r.authorityForms.length === 0
            ? "no authority form created"
            : `form ${r.authorityForms.map((f) => f.status.toLowerCase().replace(/_/g, " ")).join(", ")}`,
      })),
    },
    gaps: [
      "Which technician attended is not used here; the list is by job.",
    ],
  };
};

/** Xero sync state for recent invoices, and payments not yet reconciled. */
export const getXeroReconciliation: OwnerTool = async (_ctx, reach) => {
  const invoices = await prisma.invoice.findMany({
    where: { AND: [reach.money, { status: { notIn: ["DRAFT", "CANCELLED"] } }] },
    orderBy: { invoiceDate: "desc" },
    take: XERO_CHECK_LIMIT,
    select: { id: true },
  });
  const ids = invoices.map((i) => i.id);
  const [syncRows, unreconciled] = await Promise.all([
    ids.length === 0
      ? Promise.resolve([] as { entityId: string; state: string }[])
      : prisma.xeroSyncStatus.findMany({
          where: { entityType: "invoice", entityId: { in: ids } },
          take: XERO_CHECK_LIMIT,
          select: { entityId: true, state: true },
        }),
    prisma.invoicePayment.count({
      where: { AND: [{ invoice: reach.money }, { reconciled: false }] },
    }),
  ]);
  const byState: Record<string, number> = {};
  for (const row of syncRows) byState[row.state] = (byState[row.state] ?? 0) + 1;
  const tracked = new Set(syncRows.map((r) => r.entityId));
  return {
    tool: "get_xero_reconciliation",
    facts: {
      invoicesChecked: ids.length,
      syncedToXero: byState.synced ?? 0,
      waitingToSync: (byState.queued ?? 0) + (byState.syncing ?? 0),
      failedToSync: (byState.failed ?? 0) + (byState.dead_letter ?? 0),
      neverSent: ids.filter((id) => !tracked.has(id)).length,
      paymentsNotReconciled: unreconciled,
    },
    gaps: [
      "Bank-feed reconciliation inside Xero itself is not read; this covers RestoreAssist's own sync and payment records.",
    ],
  };
};

/** Money received in the last seven days, by currency. */
export const getWeekRevenue: OwnerTool = async (ctx, reach) => {
  const now = nowOf(ctx);
  const since = new Date(now.getTime() - 7 * DAY_MS);
  const groups = await prisma.invoicePayment.groupBy({
    by: ["currency"],
    where: { AND: [{ invoice: reach.money }, { paymentDate: { gte: since } }] },
    _sum: { amount: true },
    _count: { _all: true },
  });
  return {
    tool: "get_week_revenue",
    facts: {
      period: "last 7 days",
      received: groups.map((g) => ({
        currency: g.currency,
        payments: g._count._all,
        amount: dollars(g._sum.amount ?? 0),
      })),
    },
  };
};

export const OWNER_TOOLS = {
  get_jobs_by_stage: getJobsByStage,
  get_stalled_jobs: getStalledJobs,
  get_quotes_awaiting_approval: getQuotesAwaitingApproval,
  get_unpaid_invoices: getUnpaidInvoices,
  get_invoice_follow_ups_due: getInvoiceFollowUpsDue,
  get_report_follow_ups: getReportFollowUps,
  get_reports_not_sent: getReportsNotSent,
  get_authority_forms_missing: getAuthorityFormsMissing,
  get_xero_reconciliation: getXeroReconciliation,
  get_week_revenue: getWeekRevenue,
} as const;

export type OwnerToolName = keyof typeof OWNER_TOOLS;
