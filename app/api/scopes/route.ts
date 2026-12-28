import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { applyRateLimit } from "@/lib/rate-limiter";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import {
  parseEquipmentParameters,
  parseSiteVariables,
  serializeEquipmentParameters,
  serializeSiteVariables,
} from "@/lib/scope-json-helpers";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import {
  invoiceableJobStillHeld,
  resolvePriceableReport,
  resolveOwnReach,
} from "@/lib/auth/assert-tenancy";
import { recordMutationAudit } from "@/lib/audit-log";
import { retireClientAnswer, scopeChanged } from "@/lib/estimate/client-approval";
import { lockReportForPricing } from "@/lib/estimate/report-pricing-lock";
import { readPricingFreeze } from "@/lib/estimate/pricing-freeze";

export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }
  // RA-8494: prices only for a caller who may see money (never a technician).
  const priceGate = await assertMoneyViewer(session);
  if (!priceGate.ok) {
    return apiError(request, {
      code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
      message: priceGate.reason,
      status: priceGate.status,
    });
  }
  const userId = session.user.id;

  const rateLimited = await applyRateLimit(request, {
    maxRequests: 20,
    prefix: "scopes",
    key: userId,
  });
  if (rateLimited) return rateLimited;

  // RA-8809: whose report this is, asked BEFORE the idempotency layer, which
  // would otherwise replay a stored answer to a caller who has since lost reach.
  const peek = await request
    .clone()
    .json()
    .catch(() => null);
  if (peek === null) {
    return apiError(request, {
      code: "VALIDATION",
      message: "Invalid JSON body",
      status: 400,
    });
  }
  if (typeof peek.reportId !== "string" || !peek.reportId || !peek.scopeType) {
    return apiError(request, {
      code: "VALIDATION",
      message: "Missing required fields: reportId, scopeType",
      status: 400,
    });
  }
  const reportId: string = peek.reportId;
  // RA-6800: the caller must be able to price the target report before any
  // scope is created or overwritten. 404 (not 403) so ids cannot be probed.
  const priceable = await resolvePriceableReport(session, reportId);
  if (!priceable.ok) {
    return apiError(request, {
      code: "NOT_FOUND",
      message: priceable.reason,
      status: priceable.status,
    });
  }
  const { reportOwnerId } = priceable.data;

  // RA-1266: scope creation is a record-of-truth document — duplicates
  // undermine the scope/cost audit trail.
  return withIdempotency(request, userId, async (rawBody) => {
    try {
      let body: any;
      try {
        const parsed = rawBody ? JSON.parse(rawBody) : {};
        body =
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? parsed
            : {};
      } catch {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid JSON body",
          status: 400,
        });
      }
      const {
        scopeType,
        siteVariables,
        labourParameters,
        equipmentParameters,
        chemicalApplication,
        timeCalculations,
        summary,
        complianceNotes,
        assumptions,
      } = body;

      // Verify prisma.scope exists
      if (!prisma || typeof prisma.scope === "undefined") {
        return apiError(request, {
          code: "INTERNAL",
          message: "Database models not initialized. Please contact support.",
          status: 500,
          context: { reason: "prisma.scope model unavailable" },
        });
      }

      const scopeFields = {
        reportId,
        scopeType,
        // RA-1366 — emit _v:1 on every write so readers know the shape.
        siteVariables: serializeSiteVariables(siteVariables),
        labourParameters: labourParameters
          ? JSON.stringify(labourParameters)
          : null,
        equipmentParameters: serializeEquipmentParameters(equipmentParameters),
        chemicalApplication: chemicalApplication
          ? JSON.stringify(chemicalApplication)
          : null,
        timeCalculations: timeCalculations
          ? JSON.stringify(timeCalculations)
          : null,
        labourCostTotal: summary?.labourCostTotal || 0,
        equipmentCostTotal: summary?.equipmentCostTotal || 0,
        chemicalCostTotal: summary?.chemicalCostTotal || 0,
        totalDuration: summary?.totalDuration || 0,
        complianceNotes: complianceNotes || null,
        assumptions: assumptions || null,
        updatedBy: userId,
      };

      // RA-8809: one save at a time per report, and nothing is decided from a
      // row read before the lock.
      const outcome = await prisma.$transaction(async (tx) => {
        await lockReportForPricing(tx, reportId);
        if (!(await invoiceableJobStillHeld(tx, priceable.data))) {
          return {
            refused: {
              code: "NOT_FOUND",
              message: "Report not found",
              status: 404,
            },
          } as const;
        }

        // Frozen is read from the report, so it holds for a first save as
        // well as for an edit.
        const freeze = await readPricingFreeze(tx, reportId);
        if (freeze.scopeApproved || freeze.estimateFrozen) {
          return {
            refused: {
              code: "CONFLICT",
              message:
                "Approved scope content is immutable. Use the scope variation workflow for changes.",
              status: 409,
            },
          } as const;
        }

        const existingScope = await tx.scope.findFirst({
          where: { reportId },
        });
        if (!existingScope) {
          return {
            created: true,
            // A request from before there was a scope was about nothing.
            retired: await retireClientAnswer(tx, reportId, "SCOPE_OF_WORK"),
            saved: await tx.scope.create({
              data: {
                ...scopeFields,
                createdBy: userId,
                userId: reportOwnerId,
              },
            }),
          } as const;
        }

        // Who the scope belongs to and who first made it do not change.
        const saved = await tx.scope.update({
          where: { id: existingScope.id, report: { userId: reportOwnerId } },
          data: scopeFields,
        });
        // RA-8455: the client answers one exact scope.
        const retired = scopeChanged(existingScope, saved)
          ? await retireClientAnswer(tx, reportId, "SCOPE_OF_WORK")
          : null;
        return { created: false, saved, retired } as const;
      });

      if (outcome.refused) {
        return apiError(request, outcome.refused);
      }
      const scope = outcome.saved;

      await recordMutationAudit({
        resource: "scope",
        resourceId: scope.id,
        verb: outcome.created ? "CREATE" : "UPDATE",
        action: "scope.save",
        actorUserId: userId,
        metadata: {
          reportId,
          reportOwnerId,
          ...(outcome.retired ? { retiredClientAnswer: outcome.retired } : {}),
        },
        request,
      });

      return NextResponse.json({
        id: scope.id,
        reportId: scope.reportId,
        scopeType: scope.scopeType,
        siteVariables: parseSiteVariables(scope.siteVariables),
        labourParameters: scope.labourParameters
          ? JSON.parse(scope.labourParameters)
          : null,
        equipmentParameters: parseEquipmentParameters(
          scope.equipmentParameters,
        ),
        chemicalApplication: scope.chemicalApplication
          ? JSON.parse(scope.chemicalApplication)
          : null,
        timeCalculations: scope.timeCalculations
          ? JSON.parse(scope.timeCalculations)
          : null,
        labourCostTotal: scope.labourCostTotal,
        equipmentCostTotal: scope.equipmentCostTotal,
        chemicalCostTotal: scope.chemicalCostTotal,
        totalDuration: scope.totalDuration,
        complianceNotes: scope.complianceNotes,
        assumptions: scope.assumptions,
      });
    } catch (error: any) {
      // Provide more detailed error messages
      if (error?.code === "P2002") {
        return apiError(request, {
          code: "CONFLICT",
          message: "A scope already exists for this report",
          status: 409,
        });
      }

      if (error?.code === "P2003") {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid report ID. Report does not exist.",
          status: 400,
        });
      }

      console.error("Error saving scope:", error);

      // RA-1548 — the two 500s below carry a `details` sibling field, so they
      // are left on raw NextResponse (envelope has no slot for it).
      if (
        error?.message?.includes("prisma.scope") ||
        error?.message?.includes("undefined")
      ) {
        return NextResponse.json(
          {
            error:
              "Database models not initialized. Please restart the development server after running 'npx prisma generate'.",
            details:
              "Prisma Scope model not found. This usually happens when Prisma Client needs to be regenerated.",
          },
          { status: 500 },
        );
      }

      return fromException(request, error, { stage: "save" });
    }
  });
}

export async function GET(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);

    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }
    // RA-8494: prices only for a caller who may see money (never a technician).
    const priceGate = await assertMoneyViewer(session);
    if (!priceGate.ok) {
      return apiError(request, {
        code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: priceGate.reason,
        status: priceGate.status,
      });
    }

    const { searchParams } = new URL(request.url);
    const reportId = searchParams.get("reportId");

    if (reportId) {
      // Verify prisma.scope exists
      if (!prisma || typeof prisma.scope === "undefined") {
        return apiError(request, {
          code: "INTERNAL",
          message: "Database models not initialized",
          status: 500,
          context: { reason: "prisma.scope model unavailable" },
        });
      }

      // Get scope for specific report. RA-6800 / RA-8809: only for a caller
      // who may price that report. Otherwise 404, which also avoids leaking
      // whether the report exists.
      const priceable = await resolvePriceableReport(session, reportId);
      if (!priceable.ok) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Scope not found",
          status: priceable.status,
        });
      }
      const scope = await prisma.scope.findFirst({
        where: { reportId, report: { userId: priceable.data.reportOwnerId } },
      });

      if (!scope) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Scope not found",
          status: 404,
        });
      }

      return NextResponse.json({
        id: scope.id,
        reportId: scope.reportId,
        scopeType: scope.scopeType,
        siteVariables: parseSiteVariables(scope.siteVariables),
        labourParameters: scope.labourParameters
          ? JSON.parse(scope.labourParameters)
          : null,
        equipmentParameters: parseEquipmentParameters(
          scope.equipmentParameters,
        ),
        chemicalApplication: scope.chemicalApplication
          ? JSON.parse(scope.chemicalApplication)
          : null,
        timeCalculations: scope.timeCalculations
          ? JSON.parse(scope.timeCalculations)
          : null,
        labourCostTotal: scope.labourCostTotal,
        equipmentCostTotal: scope.equipmentCostTotal,
        chemicalCostTotal: scope.chemicalCostTotal,
        totalDuration: scope.totalDuration,
        complianceNotes: scope.complianceNotes,
        assumptions: scope.assumptions,
      });
    }

    // Get all scopes for user, less any on reports no longer theirs to see the
    // money of (a business they have left).
    // RA-8809: the caller's own records, less any a business they left holds.
    const reach = await resolveOwnReach(session);
    if (!reach.ok) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: reach.reason,
        status: reach.status,
      });
    }
    // RA-1376: bounded list query (CLAUDE.md rule 4).
    const scopes = await prisma.scope.findMany({
      where: { userId: session.user.id, report: reach.data },
      include: {
        report: {
          select: {
            id: true,
            title: true,
            clientName: true,
            propertyAddress: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
      take: 50,
    });

    return NextResponse.json(
      scopes.map((scope: (typeof scopes)[number]) => ({
        id: scope.id,
        reportId: scope.reportId,
        scopeType: scope.scopeType,
        siteVariables: parseSiteVariables(scope.siteVariables),
        labourParameters: scope.labourParameters
          ? JSON.parse(scope.labourParameters)
          : null,
        equipmentParameters: parseEquipmentParameters(
          scope.equipmentParameters,
        ),
        chemicalApplication: scope.chemicalApplication
          ? JSON.parse(scope.chemicalApplication)
          : null,
        timeCalculations: scope.timeCalculations
          ? JSON.parse(scope.timeCalculations)
          : null,
        labourCostTotal: scope.labourCostTotal,
        equipmentCostTotal: scope.equipmentCostTotal,
        chemicalCostTotal: scope.chemicalCostTotal,
        totalDuration: scope.totalDuration,
        complianceNotes: scope.complianceNotes,
        assumptions: scope.assumptions,
        report: scope.report,
      })),
    );
  } catch (error: any) {
    console.error("Error fetching scopes:", error);

    if (
      error?.message?.includes("prisma.scope") ||
      error?.message?.includes("undefined")
    ) {
      return NextResponse.json(
        {
          error:
            "Database models not initialized. Please restart the development server after running 'npx prisma generate'.",
          details: "Prisma Scope model not found.",
        },
        { status: 500 },
      );
    }

    return fromException(request, error, { stage: "list" });
  }
}
