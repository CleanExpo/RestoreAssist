/**
 * P4-5 — cross-job completeness projections (read-only; cannot author state).
 */

import type { Prisma, PrismaClient } from "@prisma/client";
import { INACTIVE_INSPECTION_STATUSES } from "@/lib/inspections/active-status";
import { CLAIM_READINGS, moistureFacts } from "@/lib/margot/claim-context";
import { evaluateCompletenessForClaimType } from "./claim-type-pack";
import { daysSince } from "./inbox-ageing";

export type CompletenessInboxRow = {
  inspectionId: string;
  inspectionNumber: string | null;
  propertyAddress: string;
  status: string;
  completionPercent: number;
  blocking: string[];
  createdAt: string;
  updatedAt: string;
  /** Whole days since last job update — used for SLA badges in the inbox. */
  daysIdle: number;
};

export type CompletenessInbox = {
  rows: CompletenessInboxRow[];
  /** Active jobs judged this time. */
  checked: number;
  /** Every active job in reach, checked or not. */
  totalActive: number;
  /** Jobs that were read but could not be judged. */
  skipped: number;
};

/**
 * An empty `rows` means "nothing is missing" only when `checked` equals
 * `totalActive`: the list reads the most recently updated jobs up to a limit.
 *
 * Everything is read in one go, so the number of database queries is the same
 * for one job and for a hundred.
 */
export async function listCompletenessInboxForOwner(
  prisma: Pick<PrismaClient, "inspection">,
  args: { userId: string; organizationId?: string | null },
  opts: { limit?: number } = {},
): Promise<CompletenessInbox> {
  const limit = Math.min(opts.limit ?? 50, 100);
  const orgId =
    typeof args.organizationId === "string" && args.organizationId.length > 0
      ? args.organizationId
      : null;

  const where: Prisma.InspectionWhereInput = {
    status: { notIn: [...INACTIVE_INSPECTION_STATUSES] },
    ...(orgId
      ? {
          OR: [{ userId: args.userId }, { user: { organizationId: orgId } }],
        }
      : { userId: args.userId }),
  };

  const [inspections, active] = await Promise.all([
    prisma.inspection.findMany({
      where,
      orderBy: { updatedAt: "desc" },
      take: limit,
      select: {
        id: true,
        inspectionNumber: true,
        propertyAddress: true,
        status: true,
        clientId: true,
        claimType: true,
        createdAt: true,
        updatedAt: true,
        report: { select: { incidentDate: true } },
        waterDamageClassification: {
          select: { waterCategory: true, damageClass: true },
        },
        moistureReadings: {
          ...CLAIM_READINGS,
          // Only whether each kind exists matters here, so one of each is enough.
          distinct: ["isBaseline", "isMonitoringPoint", "unit"],
          select: { isBaseline: true, isMonitoringPoint: true, unit: true },
        },
        _count: { select: { photos: true } },
      },
    }),
    prisma.inspection.count({ where }),
  ]);

  const rows: CompletenessInboxRow[] = [];
  const skipped: string[] = [];
  for (const insp of inspections) {
    try {
      const { baselineCaptured, monitoringPointCount } = moistureFacts(
        insp.moistureReadings,
      );
      const wdc = insp.waterDamageClassification;
      const pack = evaluateCompletenessForClaimType(insp.claimType, {
        hasClient: Boolean(insp.clientId),
        hasCategoryClass: Boolean(wdc?.waterCategory && wdc?.damageClass),
        hasIncidentDate: Boolean(insp.report?.incidentDate),
        hasBaseline: baselineCaptured,
        hasMonitoringPoint: monitoringPointCount > 0,
        photoCount: insp._count.photos,
      });

      if (pack.blocking.length === 0) continue;

      rows.push({
        inspectionId: insp.id,
        inspectionNumber: insp.inspectionNumber,
        propertyAddress: insp.propertyAddress,
        status: insp.status,
        completionPercent: pack.completionPercent,
        blocking: pack.blocking,
        createdAt: insp.createdAt.toISOString(),
        updatedAt: insp.updatedAt.toISOString(),
        daysIdle: daysSince(insp.updatedAt),
      });
    } catch {
      skipped.push(insp.id);
    }
  }
  if (skipped.length > 0) {
    // Ids only: never an address or a name.
    console.error("[completeness-inbox] jobs skipped", { ids: skipped });
  }

  return {
    rows,
    checked: inspections.length - skipped.length,
    // A job added between the two reads must not make the total the smaller one.
    totalActive: Math.max(active, inspections.length),
    skipped: skipped.length,
  };
}
