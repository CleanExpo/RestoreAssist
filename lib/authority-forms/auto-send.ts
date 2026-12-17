/**
 * Founder ruling 17/12/2026: when a job comes in, the client is sent the
 * business's introduction and the authority form to sign, automatically, if
 * the business has switched that on. "Until the authority form is signed, we
 * don't send our technicians and we don't book the job in" (booking-rules.ts
 * holds that gate; this module sends, tracks and follows up).
 *
 * Idempotency: one AuthorityAutoSend row per job (unique reportId). Every
 * intake path and the hourly follow-up call ensureAutoAuthorityForm; only the
 * caller that creates the row sends.
 */
import { prisma } from "@/lib/prisma";
import { createNotification } from "@/lib/notifications";
import { createAuthorityFormForReport } from "@/lib/authority-forms/create-instance";
import { issueSigningRequest } from "@/lib/authority-forms/issue-signing-request";
import { buildRatesSummary, ratesFromSummary } from "@/lib/authority-forms/rates-summary";
import {
  evaluateReadiness,
  loadRules,
  paymentPosition,
  requiredDepositCents,
  type BookingRules,
} from "@/lib/authority-forms/booking-rules";
import { recordCommsEvent } from "@/lib/jobs/comms-chain";
import { formatMoney } from "@/lib/locale/format";
import { readEnv } from "@/lib/env";

export const AUTO_FORM_TEMPLATE_CODE = "AUTH_COMMENCE";
/** Hours between reminders to a client who hasn't signed. */
export const REMINDER_AFTER_HOURS = 24;
/** Reminders sent before the office is left to follow up by phone. */
export const MAX_REMINDERS = 3;

export type AutoSendOutcome =
  | { status: "SENT"; instanceId: string }
  | { status: "ALREADY" }
  | { status: "SKIPPED"; reason: string }
  | { status: "FAILED"; reason: string };

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === "P2002";
}

async function countryFor(organizationId: string | null | undefined): Promise<"AU" | "NZ"> {
  if (!organizationId) return "AU";
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { country: true },
  });
  return org?.country === "NZ" ? "NZ" : "AU";
}

/** The deposit line and pay link to send with the form, when a deposit is required. */
async function depositExtras(
  reportId: string,
  rules: BookingRules,
  country: "AU" | "NZ",
): Promise<{ depositLine: string | null; depositPayUrl: string | null }> {
  if (!rules.bookingRequiresDeposit) return { depositLine: null, depositPayUrl: null };
  const position = await paymentPosition(reportId);
  const required = requiredDepositCents(rules, position);
  const depositLine =
    required && required > 0
      ? `A deposit of ${formatMoney(required, country)} is needed before we can book your job.`
      : "A deposit is needed before we can book your job. We'll send you the amount.";
  // A pay link only when the job already has an open invoice with a live public link.
  const invoice = await prisma.invoice.findFirst({
    where: {
      reportId,
      status: { in: ["SENT", "VIEWED", "PARTIALLY_PAID", "OVERDUE"] },
      publicToken: { not: null },
    },
    orderBy: { createdAt: "asc" },
    select: { publicToken: true, publicTokenExpiresAt: true },
  });
  const live =
    invoice?.publicToken &&
    (!invoice.publicTokenExpiresAt || invoice.publicTokenExpiresAt.getTime() > Date.now());
  const appUrl = readEnv("NEXTAUTH_URL") || "http://localhost:3008";
  return {
    depositLine,
    depositPayUrl: live ? `${appUrl}/invoices/public/${invoice!.publicToken}` : null,
  };
}

/**
 * Send the introduction and authority form for a newly created job, once.
 * Safe to call from every intake path and from the hourly follow-up.
 */
export async function ensureAutoAuthorityForm(
  reportId: string,
  opts: { force?: boolean } = {},
): Promise<AutoSendOutcome> {
  const report = await prisma.report.findUnique({
    where: { id: reportId },
    select: {
      id: true,
      userId: true,
      workspaceId: true,
      skipAutoAuthorityForm: true,
      user: { select: { organizationId: true } },
    },
  });
  if (!report) return { status: "SKIPPED", reason: "job not found" };

  const rules = await loadRules(report.workspaceId);
  // force: the office pressed "send" on this job, whatever the switches say.
  const skipReason = opts.force
    ? null
    : !report.workspaceId
    ? "job has no business workspace"
    : !rules.autoSendAuthorityForm
      ? "automatic authority form is switched off for this business"
      : report.skipAutoAuthorityForm
        ? "switched off for this job"
        : null;

  // Claim the job first: the unique reportId is what makes this run once.
  try {
    await prisma.authorityAutoSend.create({
      data: {
        reportId,
        workspaceId: report.workspaceId,
        status: skipReason ? "SKIPPED" : "PENDING",
        reason: skipReason,
      },
    });
  } catch (err) {
    if (isUniqueViolation(err)) return { status: "ALREADY" };
    throw err;
  }
  if (skipReason) return { status: "SKIPPED", reason: skipReason };

  const fail = async (reason: string): Promise<AutoSendOutcome> => {
    await prisma.authorityAutoSend.updateMany({
      where: { reportId, status: "PENDING" },
      data: { status: "FAILED", reason },
    });
    return { status: "FAILED", reason };
  };

  const template = await prisma.authorityFormTemplate.findFirst({
    where: { code: AUTO_FORM_TEMPLATE_CODE, isActive: true },
    select: { id: true, name: true },
  });
  if (!template) return fail("the Authority to Commence Work template is not set up");

  const organizationId = report.user?.organizationId ?? null;
  const ratesSummary = rules.authorityFormIncludeRates
    ? await buildRatesSummary(organizationId)
    : null;

  const created = await createAuthorityFormForReport({
    reportId,
    templateId: template.id,
    actingUserId: report.userId,
    ratesSummary,
  });
  if (!created.ok || !created.clientSignatureId) {
    return fail("the authority form could not be created");
  }

  const form = await prisma.authorityFormInstance.findUnique({
    where: { id: created.instanceId },
    select: {
      id: true,
      status: true,
      companyName: true,
      clientName: true,
      clientAddress: true,
      template: { select: { name: true } },
    },
  });
  if (!form) return fail("the authority form could not be read back");

  const country = await countryFor(organizationId);
  const org = organizationId
    ? await prisma.organization.findUnique({
        where: { id: organizationId },
        select: { aboutCopy: true },
      })
    : null;
  const deposit = await depositExtras(reportId, rules, country);

  const issued = await issueSigningRequest({
    form,
    signatureId: created.clientSignatureId,
    extras: {
      introduction: org?.aboutCopy ?? null,
      rates: ratesFromSummary(ratesSummary),
      ...deposit,
    },
  });

  if (!issued.ok) {
    await prisma.authorityAutoSend.updateMany({
      where: { reportId, status: "PENDING" },
      data: {
        status: "FAILED",
        reason: issued.message,
        instanceId: created.instanceId,
        signatureId: created.clientSignatureId,
      },
    });
    await flagOffice(reportId, `The authority form couldn't be sent automatically: ${issued.message}`);
    return { status: "FAILED", reason: issued.message };
  }

  await prisma.authorityAutoSend.updateMany({
    where: { reportId, status: "PENDING" },
    data: {
      status: "SENT",
      reason: null,
      sentAt: new Date(),
      instanceId: created.instanceId,
      signatureId: created.clientSignatureId,
    },
  });
  await recordCommsEvent({
    reportId,
    workspaceId: report.workspaceId,
    kind: "INTRO_AND_AUTHORITY_SENT",
    channel: "EMAIL",
    actorKind: "system",
    summary: `Introduction and "${form.template.name}" sent to the client for signature`,
    content: issued.html,
  });
  return { status: "SENT", instanceId: created.instanceId };
}

/** The office users for a job: its creator and any assigned admin or manager. */
async function officeUserIds(reportId: string): Promise<string[]> {
  const report = await prisma.report.findUnique({
    where: { id: reportId },
    select: { userId: true, assignedAdminId: true, assignedManagerId: true },
  });
  if (!report) return [];
  return [
    ...new Set(
      [report.userId, report.assignedAdminId, report.assignedManagerId].filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      ),
    ),
  ];
}

async function flagOffice(reportId: string, message: string): Promise<void> {
  for (const userId of await officeUserIds(reportId)) {
    await createNotification({
      userId,
      title: "Authority form needs attention",
      message,
      type: "WARNING",
      link: `/dashboard/reports/${reportId}`,
    });
  }
}

/** Record the client opening the signing link (first time only). */
export async function markAutoFormViewed(signatureId: string): Promise<void> {
  const row = await prisma.authorityAutoSend.findFirst({
    where: { signatureId, viewedAt: null },
    select: { reportId: true, workspaceId: true },
  });
  if (!row) return;
  const updated = await prisma.authorityAutoSend.updateMany({
    where: { signatureId, viewedAt: null },
    data: { viewedAt: new Date() },
  });
  if (updated.count === 1) {
    await recordCommsEvent({
      reportId: row.reportId,
      workspaceId: row.workspaceId,
      kind: "AUTHORITY_FORM_VIEWED",
      channel: "PORTAL",
      actorKind: "client",
      summary: "The client opened the authority form",
    });
  }
}

/**
 * The client signed a form on this job. Records it on the chain and tells the
 * office the job is ready to book, if every booking rule is now met.
 */
export async function onClientSigned(reportId: string, signatureId: string): Promise<void> {
  const row = await prisma.authorityAutoSend.findUnique({
    where: { reportId },
    select: { workspaceId: true, signedAt: true },
  });
  if (row && !row.signedAt) {
    await prisma.authorityAutoSend.updateMany({
      where: { reportId, signedAt: null },
      data: { signedAt: new Date(), status: "SIGNED" },
    });
  }
  await recordCommsEvent({
    reportId,
    kind: "AUTHORITY_FORM_SIGNED",
    channel: "PORTAL",
    actorKind: "client",
    summary: `The client signed the authority form (signature ${signatureId})`,
  });
  await notifyIfReadyToBook(reportId);
}

/**
 * Tell the office "ready to book" once, when every booking rule the business
 * switched on is met. Called on signing and by the hourly follow-up (which
 * also catches deposits paid through any payment path).
 */
export async function notifyIfReadyToBook(reportId: string): Promise<boolean> {
  const report = await prisma.report.findUnique({
    where: { id: reportId },
    select: { workspaceId: true, user: { select: { organizationId: true } } },
  });
  if (!report?.workspaceId) return false;
  const rules = await loadRules(report.workspaceId);
  if (!rules.bookingRequiresSignedAuthority && !rules.bookingRequiresDeposit) return false;
  const country = await countryFor(report.user?.organizationId);
  const readiness = await evaluateReadiness(reportId, rules, country);
  if (!readiness.ready) return false;

  // Once per job: the row's readyToBookNotifiedAt is claimed atomically.
  await prisma.authorityAutoSend.upsert({
    where: { reportId },
    create: { reportId, workspaceId: report.workspaceId, status: "SIGNED" },
    update: {},
  });
  const claimed = await prisma.authorityAutoSend.updateMany({
    where: { reportId, readyToBookNotifiedAt: null },
    data: { readyToBookNotifiedAt: new Date() },
  });
  if (claimed.count !== 1) return false;

  const met = [
    readiness.signatureRequired ? "the authority form is signed" : null,
    readiness.depositRequired ? "the deposit is paid" : null,
  ].filter(Boolean);
  for (const userId of await officeUserIds(reportId)) {
    await createNotification({
      onceId: `ready-to-book-${reportId}-${userId}`,
      userId,
      title: "Signed — ready to book",
      message: `This job is ready to book: ${met.join(" and ")}.`,
      type: "SUCCESS",
      link: `/dashboard/reports/${reportId}`,
    });
  }
  await recordCommsEvent({
    reportId,
    workspaceId: report.workspaceId,
    kind: "READY_TO_BOOK",
    channel: "IN_APP",
    actorKind: "system",
    summary: `Ready to book: ${met.join(" and ")}`,
  });
  return true;
}

/** Resend the form to the client now (office button or hourly reminder). */
export async function resendAutoForm(
  reportId: string,
  opts: { actorUserId?: string | null; reminder?: boolean } = {},
): Promise<{ ok: boolean; message: string }> {
  const row = await prisma.authorityAutoSend.findUnique({
    where: { reportId },
    select: { instanceId: true, signatureId: true, workspaceId: true, signedAt: true },
  });
  if (!row?.instanceId || !row.signatureId) {
    return { ok: false, message: "No authority form has been sent for this job yet." };
  }
  if (row.signedAt) return { ok: false, message: "The client has already signed." };
  const form = await prisma.authorityFormInstance.findUnique({
    where: { id: row.instanceId },
    select: {
      id: true,
      status: true,
      companyName: true,
      clientName: true,
      clientAddress: true,
      ratesSummary: true,
      template: { select: { name: true } },
    },
  });
  if (!form) return { ok: false, message: "The authority form no longer exists." };
  const issued = await issueSigningRequest({
    form,
    signatureId: row.signatureId,
    extras: { rates: ratesFromSummary(form.ratesSummary) },
  });
  if (!issued.ok) return { ok: false, message: issued.message };
  await prisma.authorityAutoSend.updateMany({
    where: { reportId },
    data: {
      status: "SENT",
      lastReminderAt: new Date(),
      ...(opts.reminder ? { reminderCount: { increment: 1 } } : {}),
    },
  });
  await recordCommsEvent({
    reportId,
    workspaceId: row.workspaceId,
    kind: opts.reminder ? "REMINDER_SENT" : "AUTHORITY_FORM_SENT",
    channel: "EMAIL",
    actorUserId: opts.actorUserId ?? null,
    actorKind: opts.actorUserId ? "staff" : "system",
    summary: opts.reminder
      ? "Reminder: authority form sent to the client again"
      : "Authority form resent to the client",
    content: issued.html,
  });
  return { ok: true, message: "Sent." };
}

/** Hourly follow-up: send for jobs any path missed, remind, and announce ready-to-book. */
export async function runAuthorityFollowUps(now: Date = new Date()): Promise<{
  sent: number;
  reminded: number;
  ready: number;
  flagged: number;
}> {
  let sent = 0;
  let reminded = 0;
  let ready = 0;
  let flagged = 0;

  // 1. Jobs created in the last two days that no intake path handed over.
  const since = new Date(now.getTime() - 48 * 3600_000);
  const missed = await prisma.report.findMany({
    where: {
      createdAt: { gte: since },
      authorityAutoSend: null,
      workspace: { autoSendAuthorityForm: true },
    },
    select: { id: true },
    take: 50,
  });
  for (const r of missed) {
    if ((await ensureAutoAuthorityForm(r.id)).status === "SENT") sent++;
  }

  // 2. Reminders to clients who haven't signed.
  const cutoff = new Date(now.getTime() - REMINDER_AFTER_HOURS * 3600_000);
  const due = await prisma.authorityAutoSend.findMany({
    where: {
      status: "SENT",
      signedAt: null,
      reminderCount: { lt: MAX_REMINDERS },
      OR: [
        { lastReminderAt: null, sentAt: { lte: cutoff } },
        { lastReminderAt: { lte: cutoff } },
      ],
    },
    select: { reportId: true, officeFlaggedAt: true },
    take: 100,
  });
  for (const d of due) {
    const res = await resendAutoForm(d.reportId, { reminder: true });
    if (res.ok) reminded++;
    if (!d.officeFlaggedAt) {
      const claimed = await prisma.authorityAutoSend.updateMany({
        where: { reportId: d.reportId, officeFlaggedAt: null },
        data: { officeFlaggedAt: now },
      });
      if (claimed.count === 1) {
        await flagOffice(
          d.reportId,
          "The client hasn't signed the authority form yet. A reminder has been sent; you may want to call them.",
        );
        flagged++;
      }
    }
  }

  // 3. Ready to book (a deposit can arrive through any payment path).
  const waiting = await prisma.authorityAutoSend.findMany({
    where: {
      readyToBookNotifiedAt: null,
      status: { in: ["SENT", "SIGNED"] },
      createdAt: { gte: new Date(now.getTime() - 30 * 24 * 3600_000) },
    },
    select: { reportId: true },
    take: 200,
  });
  for (const w of waiting) {
    if (await notifyIfReadyToBook(w.reportId)) ready++;
  }

  return { sent, reminded, ready, flagged };
}
