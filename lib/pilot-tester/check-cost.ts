/**
 * What a judge or adjuster check cost, when its receipt is about to go or its
 * charge arrives late. Pilot budgets are closed from receipts, so neither may
 * lose a charge.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

/**
 * Options for the transaction that runs `keepPilotCosts`. A pilot's AI request
 * holds the workspace lock for up to two minutes, and the deletion waits for it.
 */
export const KEEP_PILOT_COSTS = { timeout: 150_000 };

/**
 * Deleting an inspection deletes its judge and adjuster receipts. Run this
 * first, in the transaction that deletes. A finished check's cost moves to the
 * budget. An unfinished one moves to a generation receipt with the same id,
 * which outlives the inspection: it holds the money, keeps the budget open and
 * is settled like any other.
 */
export async function keepPilotCosts(
  tx: Prisma.TransactionClient,
  inspections: Prisma.InspectionWhereInput,
) {
  const open = { reconciledAt: null };
  // Only a pilot assessment can have checks, so other jobs wait for nothing. One
  // still being written counts too: it could be saved and checked before the
  // deletion. Read those first, so one saved in between is found by the next read.
  const writing = await tx.pilotGenerationReceipt.findMany({
    where: { assessmentGenerationId: null, reservation: open },
    select: { workspaceId: true, inspectionId: true },
  });
  const deleted = writing.length === 0 ? [] : await tx.inspection.findMany({
    where: { AND: [inspections, { id: { in: writing.map((row) => row.inspectionId) } }] },
    select: { id: true },
  });
  const assessments = await tx.assessmentGeneration.findMany({
    where: { inspection: inspections, pilotBudgetReservation: open },
    select: { pilotBudgetReservation: { select: { workspaceId: true } } },
  });
  const workspaceIds = new Set([
    ...writing.filter((row) => deleted.some(({ id }) => id === row.inspectionId)).map((row) => row.workspaceId),
    ...assessments.map((row) => row.pilotBudgetReservation!.workspaceId),
  ]);
  for (const id of [...workspaceIds].sort()) {
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Workspace" WHERE "id" = ${id} FOR UPDATE`);
  }
  if (workspaceIds.size === 0) return;

  const rows = { where: { reservation: open, assessmentGeneration: { inspection: inspections } } };
  const checks = [
    ...(await tx.pilotJudgeReceipt.findMany(rows)).map((row) => ({ ...row, kind: "JUDGE" })),
    ...(await tx.pilotAdjusterReceipt.findMany(rows)).map((row) => ({ ...row, kind: "ADJUSTER" })),
  ];
  for (const row of checks) {
    if (row.status === "SUCCEEDED") {
      await tx.pilotBudgetReservation.update({
        where: { id: row.reservationId },
        data: { failedAttemptCostUsd: { increment: row.costUsd } },
      });
    } else if (!["FAILED", "OVERAGE", "NOT_CHARGED"].includes(row.status)) {
      await tx.pilotGenerationReceipt.create({
        data: {
          id: row.id,
          workspaceId: row.workspaceId,
          reservationId: row.reservationId,
          inspectionId: row.inspectionId,
          assessmentType: `${row.kind}_CHECK`,
          inputSha256: row.id,
          idempotencyKey: `deleted-check:${row.id}`,
          status: "UNRESOLVED",
          recoveryRequiredAt: new Date(),
          authorisedMaxCostUsd: row.authorisedMaxCostUsd,
          costUsd: Math.max(row.costUsd, row.authorisedMaxCostUsd),
          errorMessage: "The inspection was deleted before this check was settled",
        },
      });
    }
  }
}

/**
 * Record a check's charge when its receipt could not be ended with it: it has
 * been marked, settled or moved by a deletion since the request was sent. A
 * receipt not yet settled is settled at the charge, so nobody can enter less.
 * One settled for less is corrected, with its budget.
 */
export async function recordLateCheckCost(input: {
  kind: "JUDGE" | "ADJUSTER";
  receiptId: string;
  reservationId: string;
  costUsd: number;
  errorMessage: string;
}) {
  const { receiptId, reservationId, costUsd, errorMessage } = input;
  if (!Number.isFinite(costUsd) || costUsd <= 0) return;
  const record = () => prisma.$transaction(async (tx) => {
    await tx.$queryRaw(Prisma.sql`
      SELECT w."id" FROM "Workspace" w
      JOIN "PilotBudgetReservation" b ON b."workspaceId" = w."id"
      WHERE b."id" = ${reservationId} FOR UPDATE OF w
    `);
    // Fails, rather than read an old copy, if the budget changed during the wait.
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "PilotBudgetReservation" WHERE "id" = ${reservationId} FOR UPDATE`);
    const select = { status: true, costUsd: true, authorisedMaxCostUsd: true };
    const where = { id: receiptId };
    const own = input.kind === "JUDGE"
      ? await tx.pilotJudgeReceipt.findUnique({ where, select })
      : await tx.pilotAdjusterReceipt.findUnique({ where, select });
    const row = own ?? (await tx.pilotGenerationReceipt.findUnique({ where, select }));
    if (!row || row.status === "SUCCEEDED") return;

    // What the budget already has for this receipt.
    const settledUsd = ["FAILED", "OVERAGE", "NOT_CHARGED"].includes(row.status) ? row.costUsd : 0;
    if (settledUsd > 0 && costUsd <= settledUsd) return;
    const data = {
      status: costUsd > row.authorisedMaxCostUsd + 1e-9 ? "OVERAGE" : "FAILED",
      costUsd,
      leaseExpiresAt: null,
      terminalAt: new Date(),
      errorMessage,
      // An earlier decision that it was not charged no longer stands.
      ...(row.status === "NOT_CHARGED" ? { resolutionOutcome: null } : {}),
    };
    if (!own) await tx.pilotGenerationReceipt.update({ where, data });
    else if (input.kind === "JUDGE") await tx.pilotJudgeReceipt.update({ where, data });
    else await tx.pilotAdjusterReceipt.update({ where, data });

    // A closed budget has its totals. An open one adds up generation receipts
    // when it closes, but a failed check is added to it now.
    const { reconciledAt } = await tx.pilotBudgetReservation.findUniqueOrThrow({
      where: { id: reservationId },
      select: { reconciledAt: true },
    });
    const more = { increment: costUsd - settledUsd };
    await tx.pilotBudgetReservation.update({
      where: { id: reservationId },
      data: {
        ...(own ? { failedAttemptCostUsd: more } : {}),
        ...(reconciledAt && !own ? { generationCostUsd: more } : {}),
        ...(reconciledAt ? { totalActualCostUsd: more, reconciledSpentUsd: more } : {}),
      },
    });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  // It may be refused for waiting behind another change. Repeating it is safe,
  // and giving up would lose the charge.
  try {
    await record();
  } catch {
    await record();
  }
}
