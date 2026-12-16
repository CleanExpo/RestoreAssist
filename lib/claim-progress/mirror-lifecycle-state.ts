/**
 * P2 / V1 P1-7 — lifecycle mirrors must use ClaimProgress.version CAS,
 * not blind updateMany without version checks.
 *
 * A ClaimProgress row exists only once someone starts claim progress (or the
 * backfill cron reaches the job), so an inspection without one is normal. The
 * blind updateMany this replaced was a no-op for such an inspection; the CAS
 * version must be too, or invoice, close and reopen answer 500 for every job
 * whose progress was never started. Version drift on a row that does exist
 * still throws.
 */

import type { Prisma, ClaimState } from "@prisma/client";

export class ClaimProgressMirrorConflict extends Error {
  constructor(message = "ClaimProgress version drift") {
    super(message);
    this.name = "ClaimProgressMirrorConflict";
  }
}

/**
 * The ClaimProgress row of a job. Older rows are keyed only by the report
 * (inspectionId null), so a job with a report also matches the row of ITS
 * report, but never a row another inspection owns. `reportId` must come from
 * the inspection row read inside the caller's tenancy scope.
 */
export function claimProgressWhereForJob(args: {
  inspectionId: string;
  reportId?: string | null;
  childInspectionFilter?: Prisma.InspectionWhereInput;
}): Prisma.ClaimProgressWhereInput {
  const byInspection: Prisma.ClaimProgressWhereInput = {
    inspectionId: args.inspectionId,
    ...(args.childInspectionFilter && { inspection: args.childInspectionFilter }),
  };
  if (!args.reportId) return byInspection;
  return {
    OR: [
      byInspection,
      {
        reportId: args.reportId,
        OR: [{ inspectionId: null }, { inspectionId: args.inspectionId }],
      },
    ],
  };
}

export async function mirrorClaimProgressLifecycleState(
  tx: Prisma.TransactionClient,
  args: {
    inspectionId: string;
    childInspectionFilter?: Prisma.InspectionWhereInput;
    /** The job's report, read in scope: also finds a report-keyed row. */
    reportId?: string | null;
    previousState: ClaimState;
    currentState: ClaimState;
    closedAt?: Date | null;
    /**
     * The version the caller read its `previousState` from. When given, the
     * update only lands if the row is still at that version, so the audit
     * trail's fromState can't go stale under a concurrent transition.
     */
    expectedVersion?: number;
  },
): Promise<{ version: number | null }> {
  const row = await tx.claimProgress.findFirst({
    where: claimProgressWhereForJob(args),
    select: { id: true, version: true },
  });
  if (!row) {
    // Nothing to mirror: progress tracking was never started for this job.
    return { version: null };
  }

  const updated = await tx.claimProgress.updateMany({
    where: { id: row.id, version: args.expectedVersion ?? row.version },
    data: {
      previousState: args.previousState,
      currentState: args.currentState,
      version: { increment: 1 },
      ...(args.closedAt !== undefined ? { closedAt: args.closedAt } : {}),
    },
  });
  if (updated.count === 0) {
    throw new ClaimProgressMirrorConflict();
  }
  return { version: (args.expectedVersion ?? row.version) + 1 };
}
