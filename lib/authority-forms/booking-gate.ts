/**
 * The booking gate for one job (founder ruling 17/12/2026): "If there was no
 * authority form signed and no deposit paid, we didn't book the job in." Each
 * condition is the business's own switch (booking-rules.ts).
 *
 * Scope: booking and assigning a visit (JobAppointment). The on-site drying
 * gate is separate and not touched here.
 *
 * A job whose inspection has no linked report has no authority form or
 * invoices to check, so it is never gated.
 */
import { prisma } from "@/lib/prisma";
import {
  evaluateReadiness,
  loadRules,
  NO_RULES,
  roleMayOverride,
  type BookingRules,
} from "@/lib/authority-forms/booking-rules";
import { recordCommsEvent } from "@/lib/jobs/comms-chain";

export interface BookingGate {
  ready: boolean;
  reasons: string[];
  message: string;
  reportId: string | null;
  callerMayOverride(userId: string): Promise<boolean>;
  recordOverride(
    userId: string,
    reason: string,
  ): Promise<{ ok: true } | { ok: false; message: string }>;
}

async function dbRole(userId: string): Promise<string | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { role: true },
  });
  return user?.role ?? null;
}

export async function bookingGateForInspection(
  inspectionId: string,
  /** Dollar figures in the reasons only for a caller who passed canSeeMoney. */
  opts: { showAmounts?: boolean } = {},
): Promise<BookingGate> {
  const inspection = await prisma.inspection.findUnique({
    where: { id: inspectionId },
    select: {
      reportId: true,
      workspaceId: true,
      report: { select: { workspaceId: true, user: { select: { organizationId: true } } } },
    },
  });
  const reportId = inspection?.reportId ?? null;
  const workspaceId = inspection?.workspaceId ?? inspection?.report?.workspaceId ?? null;
  const rules: BookingRules = reportId ? await loadRules(workspaceId) : NO_RULES;

  let reasons: string[] = [];
  if (reportId && (rules.bookingRequiresSignedAuthority || rules.bookingRequiresDeposit)) {
    const org = inspection?.report?.user?.organizationId
      ? await prisma.organization.findUnique({
          where: { id: inspection.report.user.organizationId },
          select: { country: true },
        })
      : null;
    const readiness = await evaluateReadiness(
      reportId,
      rules,
      org?.country === "NZ" ? "NZ" : "AU",
      opts,
    );
    reasons = readiness.reasons;
  }
  const ready = reasons.length === 0;

  return {
    ready,
    reasons,
    message: ready
      ? ""
      : `This job can't be booked yet. ${reasons.join(" ")} Resend the form or record a reason to book anyway.`,
    reportId,
    async callerMayOverride(userId) {
      return roleMayOverride(await dbRole(userId), rules);
    },
    async recordOverride(userId, reason) {
      if (!roleMayOverride(await dbRole(userId), rules)) {
        return {
          ok: false,
          message:
            rules.bookingOverrideRole === "OWNER"
              ? "Only the business owner can book a job before its booking rules are met."
              : "Only the owner or a manager can book a job before its booking rules are met.",
        };
      }
      if (reason.length < 5) {
        return { ok: false, message: "Give a reason for booking anyway (at least 5 characters)." };
      }
      // AuditLog is the inspection's existing audit trail; the comms chain
      // carries it onto the job's chain of custody too.
      await prisma.auditLog.create({
        data: {
          inspectionId,
          action: "BOOKING_RULES_OVERRIDE",
          entityType: "JobAppointment",
          userId,
          changes: JSON.stringify({ reason, unmet: reasons }),
        },
      });
      if (reportId) {
        await recordCommsEvent({
          reportId,
          workspaceId,
          kind: "BOOKING_OVERRIDE",
          channel: "SYSTEM",
          actorUserId: userId,
          summary: `Booked before the booking rules were met. Reason: ${reason}`.slice(0, 500),
        });
      }
      return { ok: true };
    },
  };
}
