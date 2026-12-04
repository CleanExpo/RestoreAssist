/**
 * GET /api/inspections/[id]/report-prefill
 *
 * What a new report form can learn from an inspection the technician has already
 * filled in. Backs the "Generate report" button on the inspections list, which
 * has always passed `?inspectionId=` to /dashboard/reports/new and had it
 * ignored — so the technician retyped the address, postcode, their own name, the
 * attendance date and the water classification into a second copy free to
 * disagree with the first.
 *
 * The mapping itself lives in lib/reports/inspection-prefill.ts and is pure. This
 * route is only auth, ownership and a narrow select: keeping the mapping out of
 * the route is what lets it be tested without a database, and keeps one owner for
 * "inspection -> report fields" rather than one per calling surface.
 *
 * RA-8878: it also returns the job's client name and contact, claim number and
 * insurer. The client is read ONLY through the caller's client reach
 * (resolveClientReach), never through the job's relation: being able to open
 * a job does not make its client visible. A client the caller cannot reach is
 * absent, exactly as if none were linked; a failed client read is reported
 * as `unavailable: ["client"]` so it is never mistaken for "no client".
 *
 * Read-only. It creates nothing and writes nothing — a technician who opens the
 * form and walks away has not started a report.
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import {
  assertInspectionTenancy,
  resolveClientReach,
} from "@/lib/auth/assert-tenancy";
import { buildReportPrefill } from "@/lib/reports/inspection-prefill";
import { isValidInsurerId } from "@/lib/insurer-profiles";
import { reportError } from "@/lib/observability";
import {
  enhancedReportJurisdiction,
  resolveEnhancedReportStateInfo,
} from "@/lib/services/ai/generate-enhanced-report";

interface RouteParams {
  params: Promise<{ id: string }>;
}

export async function GET(request: NextRequest, { params }: RouteParams) {
  try {
    const session = await getServerSession(authOptions);
    const { id } = await params;

    // Via the shared helper rather than a `userId: session.user.id` where-clause.
    // Direct ownership alone would 404 an active workspace member generating a
    // report from a colleague's inspection, which is the ordinary case on any
    // job with more than one technician. The helper also unifies "not yours"
    // with "does not exist" so ids cannot be enumerated across tenants.
    const tenancy = await assertInspectionTenancy(session, id);
    if (!tenancy.ok) {
      return apiError(request, {
        code: tenancy.status === 401 ? "UNAUTHORIZED" : "NOT_FOUND",
        message: tenancy.reason,
        status: tenancy.status,
      });
    }

    const inspection = await prisma.inspection.findUnique({
      where: { id },
      select: {
        inspectionNumber: true,
        jobNumber: true,
        propertyAddress: true,
        propertyPostcode: true,
        propertyCountry: true,
        inspectionDate: true,
        technicianName: true,
        lossDescription: true,
        claimType: true,
        propertyYearBuilt: true,
        propertyWallConstruction: true,
        propertyWallMaterial: true,
        waterDamageClassification: {
          select: {
            waterCategory: true,
            damageClass: true,
            lossSourceType: true,
          },
        },
        classifications: {
          // Newest first; buildReportPrefill takes the first FINAL row. Bounded
          // because an inspection reclassified many times must not drag its whole
          // history into a form load.
          orderBy: { createdAt: "desc" },
          take: 20,
          select: { category: true, class: true, isFinal: true },
        },
        // RA-8878. The client id only: client fields are read below through
        // the caller's client reach, never through this relation.
        clientId: true,
        claimNumber: true,
        insurerTemplateId: true,
        insurerProfile: { select: { name: true } },
      },
    });

    if (!inspection) {
      // Only reachable if the row disappears between the tenancy read and this
      // one. Answered the same way as "not yours", per the helper's contract.
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }

    const { clientId, ...job } = inspection;
    const unavailable: string[] = [];
    let client: Awaited<ReturnType<typeof readReachableClient>> = null;
    if (clientId) {
      try {
        client = await readReachableClient(session, clientId);
      } catch (error) {
        // A fault, not a refusal: say so, and still return the job's fields.
        reportError(error, { stage: "inspection:report-prefill:client", inspectionId: id });
        unavailable.push("client");
      }
    }

    const templateId = inspection.insurerTemplateId?.trim();
    if (templateId && !isValidInsurerId(templateId)) {
      console.warn(
        "[warn]",
        JSON.stringify({
          stage: "inspection:report-prefill:insurer",
          message: "insurerTemplateId is not a known insurer template",
          inspectionId: id,
          insurerTemplateId: templateId,
        }),
      );
    }

    const prefill = buildReportPrefill({ ...job, client });

    // RA-7625: the law the form's default report instructions name. Same
    // function and inputs report generation uses. The organisation is the
    // caller's, as in generate-enhanced, because the caller generates.
    const callerId = session?.user?.id;
    const caller = callerId
      ? await prisma.user.findUnique({
          where: { id: callerId },
          select: { organization: { select: { country: true } } },
        })
      : null;
    const lawJurisdiction = enhancedReportJurisdiction(
      resolveEnhancedReportStateInfo({
        propertyAddress: inspection.propertyAddress,
        propertyPostcode: inspection.propertyPostcode,
        inspectionCountry: inspection.propertyCountry,
        organisationCountry: caller?.organization?.country ?? null,
      }),
    );

    return NextResponse.json({
      inspectionNumber: inspection.inspectionNumber,
      // RA-7625: not a form field, so not in `fields`/`filled`.
      lawJurisdiction,
      fields: prefill.fields,
      filled: prefill.filled,
      ...(unavailable.length > 0 ? { unavailable } : {}),
    });
  } catch (error) {
    return fromException(request, error, { stage: "inspection:report-prefill" });
  }
}

/**
 * The job's client, if the caller may see it; null when the caller's client
 * reach does not include it (or the reach is refused). Throws on a fault so
 * the caller can tell "not yours" from "could not read".
 */
async function readReachableClient(
  session: Awaited<ReturnType<typeof getServerSession>>,
  clientId: string,
) {
  const reach = await resolveClientReach(session as Parameters<typeof resolveClientReach>[0]);
  if (!reach.ok) return null;
  return prisma.client.findFirst({
    where: { AND: [{ id: clientId }, reach.data] },
    select: { name: true, contactPerson: true, phone: true, email: true },
  });
}
