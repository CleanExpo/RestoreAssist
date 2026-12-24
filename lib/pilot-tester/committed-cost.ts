/**
 * What a pilot reservation has already spent or promised. The assessment,
 * judge and adjuster checks all ask this before a paid request, so they share
 * one sum.
 *
 * A finished generation receipt carries its own cost, whether or not its
 * assessment was saved, and reconciliation adds up the same receipts. A saved
 * assessment is counted only while no finished receipt is linked to it. That
 * can count a charge twice and refuse early; it never misses one.
 *
 * Judge and adjuster costs also come from their receipts. A failed one was added
 * to `failedAttemptCostUsd` when it ended.
 */
import { Prisma } from "@prisma/client";

const CHECK_RECEIPT = { select: { status: true, authorisedMaxCostUsd: true, costUsd: true } };

/** The rows `pilotCommittedUsd` needs, for a reservation's `include`. */
export const PILOT_COMMITTED_ROWS = {
  assessmentGenerations: { select: { id: true, costEstimateUsd: true } },
  generationReceipts: {
    select: {
      status: true,
      costUsd: true,
      authorisedMaxCostUsd: true,
      assessmentGenerationId: true,
    },
  },
  judgeReceipts: CHECK_RECEIPT,
  adjusterReceipts: CHECK_RECEIPT,
} satisfies Prisma.PilotBudgetReservationInclude;

type CommittedReservation = Pick<
  Prisma.PilotBudgetReservationGetPayload<{ include: typeof PILOT_COMMITTED_ROWS }>,
  "failedAttemptCostUsd" | keyof typeof PILOT_COMMITTED_ROWS
>;

/** Statuses whose `costUsd` is the final charge. */
const FINISHED = new Set(["SUCCEEDED", "FAILED", "OVERAGE", "NOT_CHARGED"]);

/** An unfinished request holds its maximum, or its known cost if that is more. */
const held = (row: { authorisedMaxCostUsd: number; costUsd: number }) =>
  Math.max(Number(row.authorisedMaxCostUsd), Number(row.costUsd));

/** A judge or adjuster receipt, less what `failedAttemptCostUsd` already has. */
const checkCost = (row: { status: string; authorisedMaxCostUsd: number; costUsd: number }) => {
  if (!FINISHED.has(row.status)) return held(row);
  return row.status === "SUCCEEDED" ? Number(row.costUsd) : 0;
};

const sum = (amounts: number[]) => amounts.reduce((total, amount) => total + amount, 0);

export function pilotCommittedUsd(reservation: CommittedReservation): number {
  const finished = reservation.generationReceipts.filter((row) => FINISHED.has(row.status));
  const unfinished = reservation.generationReceipts.filter((row) => !FINISHED.has(row.status));
  const accountedFor = new Set(finished.map((row) => row.assessmentGenerationId));
  const saved = reservation.assessmentGenerations.filter((row) => !accountedFor.has(row.id));
  return sum([
    Number(reservation.failedAttemptCostUsd ?? 0),
    ...finished.map((row) => Number(row.costUsd)),
    ...saved.map((row) => Number(row.costEstimateUsd ?? 0)),
    ...unfinished.map(held),
    ...reservation.judgeReceipts.map(checkCost),
    ...reservation.adjusterReceipts.map(checkCost),
  ]);
}

/**
 * Deleting an inspection deletes its judge and adjuster receipts, and an open
 * budget reads their costs from there. Run this first, in the transaction that
 * deletes: it moves those costs to `failedAttemptCostUsd`, which stays. An
 * unfinished request counts at its maximum, as it did before. Generation
 * receipts outlive the inspection and need nothing.
 */
export async function keepPilotCosts(
  tx: Prisma.TransactionClient,
  inspections: Prisma.InspectionWhereInput,
) {
  const workspaces = await tx.workspace.findMany({
    where: { inspections: { some: inspections }, pilotBudgetReservations: { some: { reconciledAt: null } } },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  if (workspaces.length === 0) return;
  for (const { id } of workspaces) {
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Workspace" WHERE "id" = ${id} FOR UPDATE`);
  }
  const rows = {
    where: { reservation: { reconciledAt: null }, assessmentGeneration: { inspection: inspections } },
    select: { reservationId: true, status: true, authorisedMaxCostUsd: true, costUsd: true },
  };
  const receipts = [
    ...(await tx.pilotJudgeReceipt.findMany(rows)),
    ...(await tx.pilotAdjusterReceipt.findMany(rows)),
  ];
  for (const id of new Set(receipts.map((row) => row.reservationId))) {
    const costUsd = sum(receipts.filter((row) => row.reservationId === id).map(checkCost));
    if (costUsd === 0) continue;
    await tx.pilotBudgetReservation.update({
      where: { id },
      data: { failedAttemptCostUsd: { increment: costUsd } },
    });
  }
}
