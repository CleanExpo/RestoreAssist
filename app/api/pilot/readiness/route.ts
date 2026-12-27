/**
 * Pilot Readiness Report
 *
 * GET /api/pilot/readiness
 *   Returns the full pilot readiness report — which HYPOTHESIS claims
 *   are ready to be promoted to VALIDATED, which are still in progress,
 *   and exactly what data is still needed.
 *
 *   This is the primary tool the Product Lead uses to decide when to open
 *   a promotion PR in lib/nir-evidence-architecture.ts.
 *
 * Authentication: ADMIN role required.
 *
 * CLAIM-007 (cycle time) is auto-derived from all COMPLETED inspections
 * in the database — no manual entry required for that claim.
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  verifyAdminFromDb,
  verifyPlatformSupportOperator,
} from "@/lib/admin-auth";
import { fromException } from "@/lib/api-errors";
import { eachPage } from "@/lib/db-pages";
import { getPilotCommandCentre } from "@/lib/pilot-readiness-command-centre";
import {
  SURVEY_DISMISSED,
  countedObservations,
  generatePilotReport,
  deriveCycleTimeObservations,
  type InspectionForCycleTime,
  type PilotObservation,
  type ObservationType,
  type PilotGroup,
} from "@/lib/nir-pilot-measurement";

export async function GET(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    const auth = await verifyAdminFromDb(session);
    if (auth.response) return auth.response;
    // Tenant ADMIN is every self-registered owner (RA-7592). This handler
    // reads every COMPLETED inspection on the platform with its userId and
    // user.organizationId, so it must be platform-support staff only.
    const operator = await verifyPlatformSupportOperator(auth);
    if (operator.response) return operator.response;

    const commandCentrePromise = getPilotCommandCentre();

    // ── 1. Load all recorded observations from the database ─────────────────

    const dbObservations: PilotObservation[] = [];
    for await (const rows of eachPage((page) =>
      prisma.pilotObservation.findMany({
        where: { observationType: { not: SURVEY_DISMISSED } },
        select: {
          id: true,
          claimId: true,
          observationType: true,
          value: true,
          group: true,
          inspectionId: true,
          recordedByUserId: true,
          context: true,
          notes: true,
          createdAt: true,
        },
        ...page,
      }),
    )) {
      dbObservations.push(
        ...rows.map((r) => ({
          ...r,
          observationType: r.observationType as ObservationType,
          group: r.group as PilotGroup,
          context: r.context as Record<string, unknown> | null,
        })),
      );
    }

    // ── 2. Auto-derive CLAIM-007 cycle time from completed inspections ───────
    //
    // Group inspections by organizationId so we can check the ≥3 companies
    // requirement. Use organizationId as the companyId proxy.

    // An inspection whose owner has no organisation still counts as an
    // inspection, but never as a company.
    let totalCompletedInspections = 0;
    const byOrg = new Map<string | null, InspectionForCycleTime[]>();
    for await (const rows of eachPage((page) =>
      prisma.inspection.findMany({
        where: { status: "COMPLETED" },
        select: {
          id: true,
          inspectionDate: true,
          completedAt: true,
          userId: true,
          status: true,
          user: { select: { organizationId: true } },
        },
        ...page,
      }),
    )) {
      totalCompletedInspections += rows.length;
      for (const { user, ...inspection } of rows) {
        const orgId = user?.organizationId ?? null;
        byOrg.set(orgId, [...(byOrg.get(orgId) ?? []), inspection]);
      }
    }

    const derivedCycleTime: PilotObservation[] = [];
    for (const [orgId, inspections] of byOrg) {
      const derived = deriveCycleTimeObservations(inspections, orgId);
      derivedCycleTime.push(
        ...derived.map((d, idx) => ({
          ...d,
          id: `derived-${orgId}-${idx}`,
          createdAt: new Date(),
        })),
      );
    }

    // Merge manual DB observations with auto-derived cycle time
    // Filter out any manually recorded CLAIM-007 to avoid double-counting
    const manualNonCycleTime = dbObservations.filter(
      (o) => o.claimId !== "CLAIM-007",
    );
    const counted = countedObservations(manualNonCycleTime);
    const allObservations = [...counted, ...derivedCycleTime];

    // ── 3. Generate readiness report ─────────────────────────────────────────

    const report = generatePilotReport(allObservations);

    // ── 4. Augment with derived cycle time summary ────────────────────────────

    const cycleTimeSummary = {
      derivedFromInspections: derivedCycleTime.length,
      companies: [...byOrg.keys()].filter((id) => id !== null).length,
      totalCompletedInspections,
    };
    const commandCentre = await commandCentrePromise;

    return NextResponse.json({
      commandCentre,
      report,
      cycleTimeSummary,
      meta: {
        generatedAt: report.generatedAt,
        totalObservations: allObservations.length,
        manualObservations: counted.length,
        derivedObservations: derivedCycleTime.length,
        note: [
          "CLAIM-007 cycle time is auto-derived from completed inspections — no manual entry required.",
          "All other claims require observations submitted via POST /api/pilot/observations.",
          "When readyToPromote is non-empty, update lib/nir-evidence-architecture.ts and open a PR.",
        ],
      },
    });
  } catch (error) {
    return fromException(request, error, { stage: "readiness" });
  }
}
