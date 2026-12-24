/**
 * What a judge or adjuster check cost, when its receipt is about to go or its
 * charge arrives late. Pilot budgets are closed from receipts, so neither may
 * lose a charge.
 */
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { provenPilotCostUsd } from "@/lib/pilot-tester/budget-contract";
import { prisma } from "@/lib/prisma";

/**
 * Options for a transaction that must not give up its turn at the workspace
 * lock. Each AI request holds it for up to two minutes, and several may queue.
 */
export const WAIT_FOR_PILOT_LOCK = { maxWait: 30_000, timeout: 300_000 };

/**
 * Deleting an inspection deletes its judge and adjuster receipts. Run this
 * first, in the transaction that deletes, with `WAIT_FOR_PILOT_LOCK`. A finished
 * check's cost moves to the budget. An unfinished one moves to a generation receipt with the same id,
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
    where: { assessmentGenerationId: null, reservation: open, workspace: { inspections: { some: inspections } } },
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
  // `holdCheckCost` does not wait for the workspace, so stop it until this ends.
  const ids = Prisma.join([...workspaceIds]);
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "PilotJudgeReceipt" WHERE "workspaceId" IN (${ids}) FOR UPDATE`);
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "PilotAdjusterReceipt" WHERE "workspaceId" IN (${ids}) FOR UPDATE`);

  const rows = { where: { reservation: open, assessmentGeneration: { inspection: inspections } } };
  const checks = [
    ...(await tx.pilotJudgeReceipt.findMany(rows)).map((row) => ({ ...row, kind: "JUDGE", reply: row.receipt })),
    ...(await tx.pilotAdjusterReceipt.findMany(rows)).map((row) => ({ ...row, kind: "ADJUSTER", reply: row.result })),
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
          idempotencyKey: `deleted-check:${randomUUID()}`,
          status: "UNRESOLVED",
          recoveryRequiredAt: new Date(),
          authorisedMaxCostUsd: row.authorisedMaxCostUsd,
          costUsd: Math.max(row.costUsd, row.authorisedMaxCostUsd),
          response: { provenCostUsd: provenPilotCostUsd(row.reply) },
          errorMessage: "The inspection was deleted before this check was settled",
        },
      });
      // One person may already have approved "not charged".
      await tx.pilotNoChargeApproval.updateMany({
        where: { receiptKind: row.kind, receiptId: row.id },
        data: { receiptKind: "GENERATION" },
      });
    }
  }
}

/** An unsettled check, holding a charge that its provider's reply proves. */
const proven = (receiptId: string, costUsd: number) => {
  const open = { id: receiptId, status: { in: ["PENDING", "UNRESOLVED"] } };
  return {
    raise: { where: { ...open, costUsd: { lt: costUsd } }, data: { costUsd } },
    // The least it can be settled at by hand: see `provenPilotCostUsd`.
    floor: { where: open, data: { provenCostUsd: costUsd } },
  };
};

/**
 * Keep a check's proven charge in the transaction that already holds the
 * workspace for its request, so that it waits for no lock and no connection.
 */
export async function keepCheckCost(
  tx: Prisma.TransactionClient,
  kind: "JUDGE" | "ADJUSTER",
  receiptId: string,
  costUsd: number,
) {
  const { raise, floor } = proven(receiptId, costUsd);
  if (kind === "JUDGE") {
    await tx.pilotJudgeReceipt.updateMany(raise);
    await tx.pilotJudgeReceipt.updateMany({ where: floor.where, data: { receipt: floor.data } });
  } else {
    await tx.pilotAdjusterReceipt.updateMany(raise);
    await tx.pilotAdjusterReceipt.updateMany({ where: floor.where, data: { result: floor.data } });
  }
}

/**
 * Raise what an unsettled check holds to `costUsd`, at once: this does not wait
 * for the workspace lock. One that a deletion moved is a generation receipt with
 * the same id.
 */
export async function holdCheckCost(receiptId: string, costUsd: number, isProven = false) {
  if (!Number.isFinite(costUsd)) return;
  const { raise, floor } = proven(receiptId, costUsd);
  await prisma.pilotJudgeReceipt.updateMany(raise);
  await prisma.pilotAdjusterReceipt.updateMany(raise);
  if (isProven) {
    await prisma.pilotJudgeReceipt.updateMany({ where: floor.where, data: { receipt: floor.data } });
    await prisma.pilotAdjusterReceipt.updateMany({ where: floor.where, data: { result: floor.data } });
  }
  await prisma.pilotGenerationReceipt.updateMany(raise);
  if (isProven) {
    await prisma.pilotGenerationReceipt.updateMany({ where: floor.where, data: { response: floor.data } });
  }
}

/**
 * Record a check's charge when its receipt could not be ended with it: it has
 * been marked, settled or moved by a deletion since the request was sent. A
 * receipt not yet settled is settled at the charge, so nobody can enter less.
 * One settled for less is corrected, with its budget. This never throws, so that
 * the caller's own error is the one reported.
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
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, ...WAIT_FOR_PILOT_LOCK });
  // Settling it may wait a long time, or be refused for waiting behind another
  // change. The budget holds the whole charge before that, and repeating is safe.
  for (const step of [() => holdCheckCost(receiptId, costUsd, true), record]) {
    try {
      await step().catch(step);
    } catch (error) {
      console.error("[pilot] check charge was not recorded", { receiptId, costUsd }, error);
    }
  }
}
