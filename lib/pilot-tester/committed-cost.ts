/**
 * What a pilot reservation has already spent or promised. The assessment,
 * judge and adjuster checks all ask this before a paid request, so they share
 * one sum.
 *
 * A generation receipt carries its own cost, whether or not its assessment was
 * saved, and reconciliation adds up the same receipts. Saved assessments are
 * therefore not counted as well.
 */
import type { Prisma } from "@prisma/client";

const HELD = { status: { in: ["PENDING", "UNRESOLVED"] } };

/** The rows `pilotCommittedUsd` needs, for a reservation's `include`. */
export const PILOT_COMMITTED_ROWS = {
  generationReceipts: { select: { status: true, costUsd: true, authorisedMaxCostUsd: true } },
  judgeReceipts: { where: HELD, select: { authorisedMaxCostUsd: true } },
  adjusterReceipts: { where: HELD, select: { authorisedMaxCostUsd: true } },
} satisfies Prisma.PilotBudgetReservationInclude;

type CommittedReservation = Prisma.PilotBudgetReservationGetPayload<{
  include: typeof PILOT_COMMITTED_ROWS;
}>;

/** Statuses whose `costUsd` is the real charge. Any other holds its maximum. */
const SETTLED = new Set(["SUCCEEDED", "FAILED", "OVERAGE", "NOT_CHARGED"]);

export function pilotCommittedUsd(
  reservation: Pick<
    CommittedReservation,
    | "judgeCostUsd"
    | "adjusterCostUsd"
    | "failedAttemptCostUsd"
    | "generationReceipts"
    | "judgeReceipts"
    | "adjusterReceipts"
  >,
): number {
  const held = (rows: { authorisedMaxCostUsd: number }[]) =>
    rows.reduce((sum, row) => sum + Number(row.authorisedMaxCostUsd), 0);
  return (
    Number(reservation.judgeCostUsd ?? 0) +
    Number(reservation.adjusterCostUsd ?? 0) +
    Number(reservation.failedAttemptCostUsd ?? 0) +
    reservation.generationReceipts.reduce(
      (sum, row) =>
        sum + Number(SETTLED.has(row.status) ? row.costUsd : row.authorisedMaxCostUsd),
      0,
    ) +
    held(reservation.judgeReceipts) +
    held(reservation.adjusterReceipts)
  );
}
