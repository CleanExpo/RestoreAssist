/**
 * PUT /api/estimates/[id]/terms — this job's payment terms.
 *
 * Founder ruling 17/12/2026: the business sets a default, each client carries
 * its own terms, and a single job can override both. Send blank `termsType`
 * to drop the override so the client's (or the business's) terms apply.
 *
 * Owner or manager of the business that owns the job (the same reach as
 * approving the quote). A locked or approved quote keeps its terms: the client
 * has already said yes to them.
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import { resolvePriceableReport } from "@/lib/auth/assert-tenancy";
import { validateTerms } from "@/lib/invoices/payment-terms";

const FROZEN = new Set(["APPROVED", "LOCKED"]);

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }
    const priceGate = await assertMoneyViewer(session);
    if (!priceGate.ok) {
      return apiError(request, {
        code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: priceGate.reason,
        status: priceGate.status,
      });
    }

    const { id } = await params;
    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== "object") {
      return apiError(request, {
        code: "VALIDATION",
        message: "Send the payment terms as a JSON object",
        status: 400,
      });
    }
    const parsed = validateTerms(body, true);
    if (!parsed.ok) {
      return apiError(request, {
        code: "VALIDATION",
        message: parsed.error,
        status: 400,
      });
    }

    const estimate = await prisma.estimate.findUnique({
      where: { id },
      select: { id: true, userId: true, reportId: true, status: true },
    });
    if (!estimate) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Estimate not found",
        status: 404,
      });
    }
    const priceable = await resolvePriceableReport(session, estimate.reportId);
    if (!priceable.ok || estimate.userId !== priceable.data.reportOwnerId) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Estimate not found",
        status: 404,
      });
    }
    if (FROZEN.has(estimate.status)) {
      return apiError(request, {
        code: "CONFLICT",
        message:
          "The client has accepted this quote, so its payment terms are fixed. Make a new version to change them.",
        status: 409,
      });
    }

    const updated = await prisma.estimate.updateMany({
      where: {
        id,
        userId: priceable.data.reportOwnerId,
        status: { notIn: ["APPROVED", "LOCKED"] },
      },
      data: {
        termsType: parsed.value.termsType,
        depositPercent: parsed.value.depositPercent,
        netDays: parsed.value.netDays,
        termsNote: parsed.value.termsNote ?? null,
      },
    });
    if (updated.count === 0) {
      return apiError(request, {
        code: "CONFLICT",
        message: "The quote changed while saving. Reload and try again.",
        status: 409,
      });
    }
    return NextResponse.json({ data: { terms: parsed.value } });
  } catch (error) {
    return fromException(request, error, { stage: "estimate-terms" });
  }
}
