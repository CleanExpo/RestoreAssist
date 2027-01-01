import { after, NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { verifyAdminFromDb, verifyPlatformSupportOperator } from "@/lib/admin-auth";
import { apiError, fromException } from "@/lib/api-errors";
import { authOptions } from "@/lib/auth";
import { validateCsrf } from "@/lib/csrf";
import { EmailDeliveryNotAttempted, EmailDeliveryRejected, EmailDeliveryWithdrawn } from "@/lib/email-delivery-errors";
import { ASKED_BY } from "@/lib/founding-trial/answers";
import { cohort, type ClosedEmail } from "@/lib/founding-trial/cohort";
import { deliverTrialMail, sendThroughProvider } from "@/lib/founding-trial/delivery";
import { trialClosedEmail } from "@/lib/founding-trial/emails";
import {
  FOUNDER_DECISIONS,
  applyFounderDecision,
  type ClosedTrial,
  type FounderDecision,
} from "@/lib/founding-trial/enrolment";
import { recordTrialFeedback } from "@/lib/founding-trial/feedback";
import { fileFeedbackById } from "@/lib/founding-trial/planning";
import { emailContext } from "@/lib/founding-trial/programme";
import { hasSubscribed, trialRecords, type TrialRecord } from "@/lib/founding-trial/records";
import { reportError } from "@/lib/observability";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

/** Platform staff only, exactly as the grant itself (../route.ts). */
async function requireStaff(): Promise<{ response: NextResponse } | { userId: string }> {
  const auth = await verifyAdminFromDb(await getServerSession(authOptions));
  if (auth.response) return { response: auth.response };
  const refused = (await verifyPlatformSupportOperator(auth)).response;
  return refused ? { response: refused } : { userId: auth.user!.id };
}

export async function GET(request: NextRequest) {
  try {
    const staff = await requireStaff();
    if ("response" in staff) return staff.response;
    return NextResponse.json({ data: await cohort(prisma, new Date()) });
  } catch (err) {
    return fromException(request, err, { stage: "admin.founding-trial.cohort" });
  }
}

/**
 * POST { organizationId, action } where action is a founder decision, or
 * "add_feedback" with { startedAt, answer, text } for what a business said on the
 * phone. Decisions take what the page was showing, see StaffView.
 */
export async function POST(request: NextRequest) {
  const csrfErr = validateCsrf(request);
  if (csrfErr) return csrfErr;
  try {
    const staff = await requireStaff();
    if ("response" in staff) return staff.response;

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const organizationId = body?.organizationId;
    if (typeof organizationId !== "string" || !organizationId) {
      return apiError(request, { code: "VALIDATION", message: "Name the business.", status: 400 });
    }

    if (body?.action === "add_feedback") {
      const enrolment = await prisma.foundingTrialEnrolment.findUnique({
        where: { organizationId },
        select: { id: true },
      });
      const recorded = enrolment
        ? await recordTrialFeedback(prisma, {
            enrolmentId: enrolment.id,
            // The trial on the page they typed into. None matches no trial.
            startedAt: new Date(typeof body.startedAt === "string" ? body.startedAt : NaN),
            answer: body.answer,
            text: body.text,
          })
        : ({ ok: false, reason: "not_enrolled" } as const);
      if (!recorded.ok && recorded.reason === "earlier_trial") {
        return apiError(request, {
          code: "CONFLICT",
          message: "A new trial has started since you opened the page. If this is about the new one, save it again.",
          status: 409,
        });
      }
      if (!recorded.ok) {
        return apiError(request, {
          code: "VALIDATION",
          message:
            recorded.reason === "empty"
              ? "Pick an answer or write what they said."
              : "This business is not on the programme.",
          status: 400,
        });
      }
      after(() =>
        fileFeedbackById(prisma, recorded.feedbackId).catch((err) =>
          reportError(err, { stage: "admin.founding-trial.file" }),
        ),
      );
      return NextResponse.json({ data: { ok: true } });
    }

    if (!FOUNDER_DECISIONS.includes(body?.action as FounderDecision)) {
      return apiError(request, { code: "VALIDATION", message: "Unknown action.", status: 400 });
    }
    const action = body!.action as FounderDecision;
    const text = (value: unknown) => (typeof value === "string" ? value : null);
    const askedBy = ASKED_BY.find((a) => a.value === body?.askedBy)?.value ?? null;
    if (action === "emails_on" && !askedBy) {
      return apiError(request, { code: "VALIDATION", message: "Say how they asked for the emails again.", status: 400 });
    }
    const result = await applyFounderDecision(
      prisma,
      organizationId,
      action,
      () => new Date(),
      {
        early: body?.early === true,
        ended: body?.ended === true,
        seenEndsAt: text(body?.seenEndsAt),
        seenFeedbackAt: text(body?.seenFeedbackAt),
        seenUpdatedAt: text(body?.seenUpdatedAt) ?? "",
        seenOwnerEmail: text(body?.seenOwnerEmail),
      },
      { staffUserId: staff.userId, askedBy },
    );
    if (!result.ok) {
      return apiError(request, { code: "CONFLICT", message: result.reason, status: 409 });
    }
    const email = result.closed ? await emailClosed(organizationId, result.closed) : undefined;
    return NextResponse.json({ data: { ok: true, email } });
  } catch (err) {
    return fromException(request, err, { stage: "admin.founding-trial.decision" });
  }
}

/** Why a business is not to be told its trial closed, or null when it is. */
function whyNotTold(record: TrialRecord | undefined, closed: ClosedTrial): ClosedEmail | null {
  // A new trial since, whether or not that one is closed too. It has its own email.
  if (!record || +record.row.startedAt !== +closed.startedAt) return "changed";
  // Reopened already, by someone else: telling them it is closed would be wrong.
  if (!record.row.closedAt) return "reopened";
  const { closedAt, organization } = record.row;
  if (+closedAt !== +closed.closedAt) return "changed";
  // It is addressed to the person whose trial this was, and nobody after them.
  const { owner } = organization;
  if (owner.id !== closed.ownerId) return "changed";
  if (record.row.emailsStoppedAt) return "emails_off";
  if (hasSubscribed(owner)) return "subscribed";
  // Another trial since, for any of their businesses: theirs is not over after all.
  return owner.subscriptionStatus !== "EXPIRED" || +(owner.trialEndsAt ?? 0) !== +closed.trialEndsAt ? "changed" : null;
}

/** The trial is already closed; a failed email is reported, not undone. */
async function emailClosed(organizationId: string, closed: ClosedTrial, tries = 1): Promise<ClosedEmail> {
  const read = async () => (await trialRecords(prisma, { openOnly: false, organizationId, take: 1 }))[0];
  let changed: ClosedEmail | null = null;
  let newAddress = false;
  try {
    const record = await read();
    changed = whyNotTold(record, closed);
    if (changed) return changed;
    const to = record.row.organization.owner.email;
    await deliverTrialMail({
      enrolmentId: record.row.id,
      key: `closed:${closed.closedAt.toISOString()}`,
      secondAttempt: false,
      mail: {
        ...trialClosedEmail(emailContext(record, new Date()), closed.reason),
        to,
        organizationId,
      },
      // The last look before it leaves.
      send: async (mail) => {
        const current = await read();
        changed = whyNotTold(current, closed);
        newAddress = !changed && current.row.organization.owner.email !== to;
        if (newAddress) throw new EmailDeliveryWithdrawn("their address has changed");
        if (changed) throw new EmailDeliveryWithdrawn(`the business is now ${changed}`);
        return sendThroughProvider(mail);
      },
    });
    return "sent";
  } catch (err) {
    if (err instanceof EmailDeliveryWithdrawn) {
      if (newAddress && tries < 3) return emailClosed(organizationId, closed, tries + 1);
      if (changed) return changed;
    }
    reportError(err, { stage: "admin.founding-trial.closed-email", organizationId });
    // Anything else, a timeout say, may have gone.
    return err instanceof EmailDeliveryRejected || err instanceof EmailDeliveryNotAttempted ? "failed" : "unconfirmed";
  }
}
