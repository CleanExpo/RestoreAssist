/**
 * What a pilot reservation has already spent or promised. The assessment,
 * judge and adjuster checks all ask this before a paid request, so they share
 * one sum.
 *
 * A finished generation receipt carries its own cost, whether or not its
 * assessment was saved, and reconciliation adds up the same receipts. An
 * unfinished one linked to a saved assessment holds at least what that cost. A
 * saved assessment with no receipt linked to it is counted by itself. That can
 * count a charge twice and refuse early; it never misses one.
 *
 * Judge and adjuster costs also come from their receipts. A failed one was added
 * to `failedAttemptCostUsd` when it ended.
 */
import type { Prisma } from "@prisma/client";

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
  const savedUsd = new Map(reservation.assessmentGenerations.map((row) => [row.id, Number(row.costEstimateUsd ?? 0)]));
  const linked = new Set(reservation.generationReceipts.map((row) => row.assessmentGenerationId));
  return sum([
    Number(reservation.failedAttemptCostUsd ?? 0),
    ...finished.map((row) => Number(row.costUsd)),
    ...[...savedUsd].filter(([id]) => !linked.has(id)).map(([, usd]) => usd),
    ...unfinished.map((row) => Math.max(held(row), savedUsd.get(row.assessmentGenerationId ?? "") ?? 0)),
    ...reservation.judgeReceipts.map(checkCost),
    ...reservation.adjusterReceipts.map(checkCost),
  ]);
}
