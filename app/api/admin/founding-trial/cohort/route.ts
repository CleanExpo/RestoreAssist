import { after, NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { verifyAdminFromDb, verifyPlatformSupportOperator } from "@/lib/admin-auth";
import { apiError, fromException } from "@/lib/api-errors";
import { authOptions } from "@/lib/auth";
import { validateCsrf } from "@/lib/csrf";
import { cohort, type ClosedEmail } from "@/lib/founding-trial/cohort";
import { deliverTrialMail, sendThroughProvider } from "@/lib/founding-trial/delivery";
import { trialClosedEmail } from "@/lib/founding-trial/emails";
import {
  FOUNDER_DECISIONS,
  applyFounderDecision,
  type FounderDecision,
} from "@/lib/founding-trial/enrolment";
import { recordTrialFeedback } from "@/lib/founding-trial/feedback";
import { fileFeedbackById } from "@/lib/founding-trial/planning";
import { emailContext } from "@/lib/founding-trial/programme";
import { trialRecords } from "@/lib/founding-trial/records";
import { reportError } from "@/lib/observability";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

/** Platform staff only, exactly as the grant itself (../route.ts). */
async function refuseUnlessStaff(): Promise<NextResponse | null> {
  const auth = await verifyAdminFromDb(await getServerSession(authOptions));
  if (auth.response) return auth.response;
  return (await verifyPlatformSupportOperator(auth)).response ?? null;
}

export async function GET(request: NextRequest) {
  try {
    const refused = await refuseUnlessStaff();
    if (refused) return refused;
    return NextResponse.json({ data: await cohort(prisma, new Date()) });
  } catch (err) {
    return fromException(request, err, { stage: "admin.founding-trial.cohort" });
  }
}

/**
 * POST { organizationId, action } where action is a founder decision, or
 * "add_feedback" with { answer, text } for what a business said on the phone.
 * "close" also takes { early, seenFeedbackAt, seenUpdatedAt }, see CloseView.
 */
export async function POST(request: NextRequest) {
  const csrfErr = validateCsrf(request);
  if (csrfErr) return csrfErr;
  try {
    const refused = await refuseUnlessStaff();
    if (refused) return refused;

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
            answer: body.answer,
            text: body.text,
          })
        : ({ ok: false, reason: "not_enrolled" } as const);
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
    const early = body?.early === true;
    const text = (value: unknown) => (typeof value === "string" ? value : null);
    const result = await applyFounderDecision(prisma, organizationId, action, new Date(), {
      early,
      seenFeedbackAt: text(body?.seenFeedbackAt),
      seenUpdatedAt: text(body?.seenUpdatedAt) ?? "",
    });
    if (!result.ok) {
      return apiError(request, { code: "CONFLICT", message: result.reason, status: 409 });
    }
    const email = action === "close" ? await emailClosed(organizationId, early) : undefined;
    return NextResponse.json({ data: { ok: true, email } });
  } catch (err) {
    return fromException(request, err, { stage: "admin.founding-trial.decision" });
  }
}

/** The trial is already closed; a failed email is reported, not undone. */
async function emailClosed(organizationId: string, early: boolean): Promise<ClosedEmail> {
  try {
    const [record] = await trialRecords(prisma, { openOnly: false, organizationId, take: 1 });
    // Reopened already, by someone else: telling them it is closed would be wrong.
    if (!record?.row.closedAt) return "reopened";
    if (record.row.emailsStoppedAt) return "emails_off";
    await deliverTrialMail({
      enrolmentId: record.row.id,
      key: `closed:${record.row.closedAt.toISOString()}`,
      secondAttempt: false,
      mail: {
        ...trialClosedEmail(emailContext(record, new Date()), early),
        to: record.row.organization.owner.email,
        organizationId,
      },
      send: sendThroughProvider,
    });
    return "sent";
  } catch (err) {
    reportError(err, { stage: "admin.founding-trial.closed-email", organizationId });
    return "failed";
  }
}
