/**
 * What a pilot reservation has already spent or promised. The assessment,
 * judge and adjuster checks all ask this before a paid request, so they share
 * one sum.
 *
 * A finished generation receipt carries its own cost, whether or not its
 * assessment was saved, and reconciliation adds up the same receipts. A saved
 * assessment is counted only while no finished receipt is linked to it. That
 * can count a charge twice and refuse early; it never misses one.
 */
import type { Prisma } from "@prisma/client";

const HELD = {
  where: { status: { in: ["PENDING", "UNRESOLVED"] } },
  select: { authorisedMaxCostUsd: true, costUsd: true },
};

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
  judgeReceipts: HELD,
  adjusterReceipts: HELD,
} satisfies Prisma.PilotBudgetReservationInclude;

type CommittedReservation = Pick<
  Prisma.PilotBudgetReservationGetPayload<{ include: typeof PILOT_COMMITTED_ROWS }>,
  | "judgeCostUsd"
  | "adjusterCostUsd"
  | "failedAttemptCostUsd"
  | keyof typeof PILOT_COMMITTED_ROWS
>;

/** Statuses whose `costUsd` is the final charge. */
const FINISHED = new Set(["SUCCEEDED", "FAILED", "OVERAGE", "NOT_CHARGED"]);

/** An unfinished request holds its maximum, or its known cost if that is more. */
const held = (row: { authorisedMaxCostUsd: number; costUsd: number }) =>
  Math.max(Number(row.authorisedMaxCostUsd), Number(row.costUsd));

const sum = (amounts: number[]) => amounts.reduce((total, amount) => total + amount, 0);

export function pilotCommittedUsd(reservation: CommittedReservation): number {
  const finished = reservation.generationReceipts.filter((row) => FINISHED.has(row.status));
  const unfinished = reservation.generationReceipts.filter((row) => !FINISHED.has(row.status));
  const accountedFor = new Set(finished.map((row) => row.assessmentGenerationId));
  const saved = reservation.assessmentGenerations.filter((row) => !accountedFor.has(row.id));
  return sum([
    Number(reservation.judgeCostUsd ?? 0),
    Number(reservation.adjusterCostUsd ?? 0),
    Number(reservation.failedAttemptCostUsd ?? 0),
    ...finished.map((row) => Number(row.costUsd)),
    ...saved.map((row) => Number(row.costEstimateUsd ?? 0)),
    ...unfinished.map(held),
    ...reservation.judgeReceipts.map(held),
    ...reservation.adjusterReceipts.map(held),
  ]);
}
