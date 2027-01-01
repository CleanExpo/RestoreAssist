/**
 * Gap 3 (17/12/2026) — consumables used and receipts on a job.
 *
 * GET    the job's consumables and receipts. Rates, amounts and the suggested
 *        invoice lines only for a caller who may see money (never a technician).
 * POST   record one: { kind: "consumable", name, quantity, siteVisitId? } or
 *        { kind: "receipt", description, supplier?, amount, gstIncluded?,
 *        photoId?, siteVisitId? }. Field capture: the same reach as adding a
 *        photo (assertInspectionCapturable).
 * DELETE ?kind=consumable|receipt&itemId=… remove one that is not yet billed
 *        (owner reach, assertInspectionTenancy).
 *
 * Rules and maths: lib/consumables/job-consumables.ts.
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import {
  assertInspectionCapturable,
  assertInspectionReadable,
  assertInspectionTenancy,
} from "@/lib/auth/assert-tenancy";
import { canSeeMoney } from "@/lib/auth/redact-money";
import { resolveEffectivePricing } from "@/lib/pricing/effective-pricing";
import { resolveUserGstTreatment } from "@/lib/gst/resolve-user-gst";
import {
  parseConsumablesList,
  parseReceiptInput,
  parseUsageInput,
  rateFor,
  suggestJobItemLines,
} from "@/lib/consumables/job-consumables";

const LIST_LIMIT = 200;

const notFound = (request: NextRequest, t: { status: number }) =>
  apiError(request, {
    code: t.status === 401 ? "UNAUTHORIZED" : "NOT_FOUND",
    message: t.status === 401 ? "Unauthorized" : "Inspection not found",
    status: t.status === 401 ? 401 : 404,
  });

async function consumablesListFor(jobOwnerId: string) {
  const config = await resolveEffectivePricing(prisma, jobOwnerId);
  return parseConsumablesList(
    (config as { customFields?: string | null } | null)?.customFields ?? null,
  );
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    const { id } = await params;
    const tenancy = await assertInspectionReadable(session, id);
    if (!tenancy.ok) return notFound(request, tenancy);

    const [usages, receipts, list, money] = await Promise.all([
      prisma.jobConsumableUsage.findMany({
        where: { inspectionId: id },
        orderBy: { createdAt: "asc" },
        take: LIST_LIMIT,
        select: {
          id: true,
          siteVisitId: true,
          name: true,
          quantity: true,
          unitRateCents: true,
          billedInvoiceId: true,
          createdAt: true,
        },
      }),
      prisma.jobExpenseReceipt.findMany({
        where: { inspectionId: id },
        orderBy: { createdAt: "asc" },
        take: LIST_LIMIT,
        select: {
          id: true,
          siteVisitId: true,
          photoId: true,
          description: true,
          supplier: true,
          amountCents: true,
          gstIncluded: true,
          billedInvoiceId: true,
          createdAt: true,
        },
      }),
      consumablesListFor(tenancy.data.userId),
      canSeeMoney(session),
    ]);

    if (!money) {
      // A technician sees what was used and recorded, never a price.
      return NextResponse.json({
        data: {
          consumables: list.map((i) => ({ name: i.name })),
          usages: usages.map(({ unitRateCents: _r, ...u }) => u),
          receipts: receipts.map(({ amountCents: _a, ...r }) => r),
        },
      });
    }

    // The business's own rate (AU 10%, NZ 15%). Without an organisation
    // locale there is no safe rate, so no suggestions rather than a guess.
    let suggestions: ReturnType<typeof suggestJobItemLines> | null = null;
    try {
      const gst = await resolveUserGstTreatment(tenancy.data.userId);
      suggestions = suggestJobItemLines({ usages, receipts, gstRatePercent: gst.ratePercent });
    } catch {
      suggestions = null;
    }
    return NextResponse.json({
      data: { consumables: list, usages, receipts, suggestions },
    });
  } catch (error) {
    return fromException(request, error, { stage: "job-items-get" });
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    const { id } = await params;
    const tenancy = await assertInspectionCapturable(session, id);
    if (!tenancy.ok) return notFound(request, tenancy);
    const userId = session!.user!.id as string;

    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return apiError(request, { code: "VALIDATION", message: "Invalid JSON body", status: 400 });
    }

    // A visit or photo named in the body must belong to THIS job.
    const siteVisitId = typeof body.siteVisitId === "string" && body.siteVisitId ? body.siteVisitId : null;
    if (siteVisitId) {
      const visit = await prisma.siteVisit.findFirst({
        where: { id: siteVisitId, inspectionId: id },
        select: { id: true },
      });
      if (!visit) {
        return apiError(request, {
          code: "VALIDATION",
          message: "That visit is not on this job",
          status: 400,
          fields: { siteVisitId: "Not on this job" },
        });
      }
    }

    if (body.kind === "consumable") {
      const parsed = parseUsageInput(body);
      if (!parsed.ok) {
        return apiError(request, {
          code: "VALIDATION",
          message: parsed.message,
          status: 400,
          fields: { [parsed.field]: parsed.message },
        });
      }
      const list = await consumablesListFor(tenancy.data.userId);
      const usage = await prisma.jobConsumableUsage.create({
        data: {
          inspectionId: id,
          siteVisitId: parsed.value.siteVisitId,
          name: parsed.value.name,
          quantity: parsed.value.quantity,
          unitRateCents: rateFor(list, parsed.value.name),
          recordedById: userId,
        },
        select: { id: true, name: true, quantity: true, siteVisitId: true, createdAt: true },
      });
      return NextResponse.json({ data: usage }, { status: 201 });
    }

    if (body.kind === "receipt") {
      const parsed = parseReceiptInput(body);
      if (!parsed.ok) {
        return apiError(request, {
          code: "VALIDATION",
          message: parsed.message,
          status: 400,
          fields: { [parsed.field]: parsed.message },
        });
      }
      if (parsed.value.photoId) {
        const photo = await prisma.inspectionPhoto.findFirst({
          where: { id: parsed.value.photoId, inspectionId: id },
          select: { id: true },
        });
        if (!photo) {
          return apiError(request, {
            code: "VALIDATION",
            message: "That photo is not on this job",
            status: 400,
            fields: { photoId: "Not on this job" },
          });
        }
      }
      const receipt = await prisma.jobExpenseReceipt.create({
        data: { inspectionId: id, ...parsed.value, recordedById: userId },
        select: { id: true, description: true, supplier: true, photoId: true, siteVisitId: true, createdAt: true },
      });
      return NextResponse.json({ data: receipt }, { status: 201 });
    }

    return apiError(request, {
      code: "VALIDATION",
      message: 'kind must be "consumable" or "receipt"',
      status: 400,
      fields: { kind: "Unknown kind" },
    });
  } catch (error) {
    return fromException(request, error, { stage: "job-items-create" });
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    const { id } = await params;
    const tenancy = await assertInspectionTenancy(session, id);
    if (!tenancy.ok) return notFound(request, tenancy);

    const kind = request.nextUrl.searchParams.get("kind");
    const itemId = request.nextUrl.searchParams.get("itemId");
    if (!itemId || (kind !== "consumable" && kind !== "receipt")) {
      return apiError(request, { code: "VALIDATION", message: "kind and itemId are required", status: 400 });
    }
    // Scoped to this job and to rows not yet billed, in the delete itself.
    const where = { id: itemId, inspectionId: id, billedInvoiceId: null };
    const result =
      kind === "consumable"
        ? await prisma.jobConsumableUsage.deleteMany({ where })
        : await prisma.jobExpenseReceipt.deleteMany({ where });
    if (result.count === 0) {
      return apiError(request, {
        code: "CONFLICT",
        message: "Not found on this job, or already billed",
        status: 409,
      });
    }
    return NextResponse.json({ data: { deleted: itemId } });
  } catch (error) {
    return fromException(request, error, { stage: "job-items-delete" });
  }
}
