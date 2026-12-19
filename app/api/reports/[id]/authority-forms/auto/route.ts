/**
 * The job's automatic authority form, booking readiness and communication
 * chain of custody (founder ruling 17/12/2026).
 *
 * GET   — status (sent / viewed / signed, with times), what booking still
 *         waits on, and the append-only comms chain.
 * POST  — resend the authority form to the client now. If none was sent yet
 *         (the business had automatic sending off, or the job was created
 *         before), send it for the first time.
 * PATCH — { skipAutoAuthorityForm: boolean } per-job "don't send automatically".
 *
 * 404 for "not yours" and "doesn't exist" alike (assertReportTenancy).
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { assertReportTenancy } from "@/lib/auth/assert-tenancy";
import { canSeeMoney } from "@/lib/auth/redact-money";
import { evaluateReadiness, loadRules } from "@/lib/authority-forms/booking-rules";
import { ensureAutoAuthorityForm, resendAutoForm } from "@/lib/authority-forms/auto-send";
import { listCommsEvents } from "@/lib/jobs/comms-chain";

async function tenancyOr404(request: NextRequest, id: string) {
  const session = await getServerSession(authOptions);
  const tenancy = await assertReportTenancy(session, id);
  if (!tenancy.ok) {
    return {
      error: apiError(request, {
        code: tenancy.status === 401 ? "UNAUTHORIZED" : "NOT_FOUND",
        message: tenancy.status === 401 ? "Unauthorized" : "Job not found",
        status: tenancy.status === 401 ? 401 : 404,
      }),
    } as const;
  }
  return { reportId: tenancy.data.id, userId: session!.user!.id, session } as const;
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const t = await tenancyOr404(request, id);
    if ("error" in t) return t.error;
    const report = await prisma.report.findUnique({
      where: { id: t.reportId },
      select: {
        workspaceId: true,
        skipAutoAuthorityForm: true,
        user: { select: { organizationId: true } },
        authorityAutoSend: {
          select: {
            status: true,
            reason: true,
            sentAt: true,
            viewedAt: true,
            signedAt: true,
            reminderCount: true,
            lastReminderAt: true,
            readyToBookNotifiedAt: true,
          },
        },
      },
    });
    if (!report) {
      return apiError(request, { code: "NOT_FOUND", message: "Job not found", status: 404 });
    }
    const rules = await loadRules(report.workspaceId);
    const org = report.user?.organizationId
      ? await prisma.organization.findUnique({
          where: { id: report.user.organizationId },
          select: { country: true },
        })
      : null;
    const readiness = await evaluateReadiness(
      t.reportId,
      rules,
      org?.country === "NZ" ? "NZ" : "AU",
      // RA-8494: the deposit's dollar figures only for a caller who may see money.
      { showAmounts: await canSeeMoney(t.session) },
    );
    return NextResponse.json({
      data: {
        autoSend: report.authorityAutoSend,
        skipAutoAuthorityForm: report.skipAutoAuthorityForm,
        readyToBook: readiness.ready,
        waitingOn: readiness.reasons,
        chain: await listCommsEvents(t.reportId),
      },
    });
  } catch (error) {
    return fromException(request, error, { stage: "auto-authority-get" });
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const t = await tenancyOr404(request, id);
    if ("error" in t) return t.error;
    const existing = await prisma.authorityAutoSend.findUnique({
      where: { reportId: t.reportId },
      select: { instanceId: true },
    });
    if (!existing?.instanceId) {
      // Nothing sent yet: clear a SKIPPED/FAILED claim so the first send can run.
      await prisma.authorityAutoSend.deleteMany({
        where: { reportId: t.reportId, instanceId: null },
      });
      // The office asked for it, so it is sent even if automatic sending is
      // off for the business or this job.
      const outcome = await ensureAutoAuthorityForm(t.reportId, { force: true });
      return outcome.status === "SENT" || outcome.status === "ALREADY"
        ? NextResponse.json({ data: { sent: true } })
        : apiError(request, {
            code: "CONFLICT",
            message: `The authority form was not sent: ${outcome.reason}.`,
            status: 409,
          });
    }
    const res = await resendAutoForm(t.reportId, { actorUserId: t.userId });
    return res.ok
      ? NextResponse.json({ data: { sent: true } })
      : apiError(request, { code: "CONFLICT", message: res.message, status: 409 });
  } catch (error) {
    return fromException(request, error, { stage: "auto-authority-resend" });
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const t = await tenancyOr404(request, id);
    if ("error" in t) return t.error;
    const body = (await request.json().catch(() => null)) as {
      skipAutoAuthorityForm?: unknown;
    } | null;
    if (typeof body?.skipAutoAuthorityForm !== "boolean") {
      return apiError(request, {
        code: "VALIDATION",
        message: "skipAutoAuthorityForm (true or false) is required",
        status: 400,
      });
    }
    await prisma.report.update({
      where: { id: t.reportId },
      data: { skipAutoAuthorityForm: body.skipAutoAuthorityForm },
      select: { id: true },
    });
    return NextResponse.json({ data: { skipAutoAuthorityForm: body.skipAutoAuthorityForm } });
  } catch (error) {
    return fromException(request, error, { stage: "auto-authority-patch" });
  }
}
