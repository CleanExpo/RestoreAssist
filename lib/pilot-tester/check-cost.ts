/**
 * What a judge or adjuster check cost, when its receipt is about to go or its
 * charge arrives late. Pilot budgets are closed from receipts, so neither may
 * lose a charge.
 */
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { PilotContractError, provenPilotCostUsd } from "@/lib/pilot-tester/budget-contract";
import { pilotPrisma } from "@/lib/pilot-tester/turns";
import { prisma } from "@/lib/prisma";

/**
 * Options for a transaction that must not give up its turn at the workspace
 * lock. Each AI request holds it for up to two minutes, and several may queue.
 */
export const WAIT_FOR_PILOT_LOCK = { maxWait: 30_000, timeout: 300_000 };

const open = { reconciledAt: null };

/**
 * The workspaces to lock before these inspections are deleted. Only a pilot
 * assessment can have checks, so other jobs wait for nothing. One still being
 * written counts too: it could be saved and checked before the deletion. Those
 * are read first, so one saved in between is found by the next read.
 */
async function pilotWorkspaces(db: Prisma.TransactionClient, inspections: Prisma.InspectionWhereInput) {
  const writing = await db.pilotGenerationReceipt.findMany({
    where: { assessmentGenerationId: null, reservation: open, workspace: { inspections: { some: inspections } } },
    select: { workspaceId: true, inspectionId: true },
  });
  const deleted = writing.length === 0 ? [] : await db.inspection.findMany({
    where: { AND: [inspections, { id: { in: writing.map((row) => row.inspectionId) } }] },
    select: { id: true },
  });
  const assessments = await db.assessmentGeneration.findMany({
    where: { inspection: inspections, pilotBudgetReservation: open },
    select: { pilotBudgetReservation: { select: { workspaceId: true } } },
  });
  return new Set([
    ...writing.filter((row) => deleted.some(({ id }) => id === row.inspectionId)).map((row) => row.workspaceId),
    ...assessments.map((row) => row.pilotBudgetReservation!.workspaceId),
  ]);
}

/**
 * Run `remove`, which deletes these inspections, in a transaction that first
 * keeps what their pilot checks cost. With pilot work it waits for its turn and
 * for the workspace. Without, it waits for neither.
 */
export async function deleteKeepingPilotCosts<T>(
  inspections: Prisma.InspectionWhereInput,
  remove: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  const work = async (tx: Prisma.TransactionClient) => {
    await keepPilotCosts(tx, inspections);
    return remove(tx);
  };
  const { size } = await pilotWorkspaces(prisma, inspections);
  // Both have the long limit: a large job takes as long to delete as it needs.
  return (size > 0 ? pilotPrisma : prisma).$transaction(work, WAIT_FOR_PILOT_LOCK);
}

/**
 * Deleting an inspection deletes its judge and adjuster receipts. A finished
 * check's cost moves to the budget. An unfinished one moves to a generation
 * receipt with the same id, which outlives the inspection: it holds the money,
 * keeps the budget open and is settled like any other.
 */
async function keepPilotCosts(tx: Prisma.TransactionClient, inspections: Prisma.InspectionWhereInput) {
  const workspaceIds = await pilotWorkspaces(tx, inspections);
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

const CHECK_TABLE = { JUDGE: "PilotJudgeReceipt", ADJUSTER: "PilotAdjusterReceipt" } as const;
type CheckKind = keyof typeof CHECK_TABLE;

/** Raise what an unsettled receipt holds. A proven charge is also the least it
 * can be settled at by hand (see `provenPilotCostUsd`). Neither ever goes down. */
function raiseHold(
  db: Prisma.TransactionClient,
  table: "PilotJudgeReceipt" | "PilotAdjusterReceipt" | "PilotGenerationReceipt",
  receiptId: string,
  costUsd: number,
  isProven: boolean,
) {
  const reply = Prisma.raw({ PilotJudgeReceipt: `"receipt"`, PilotAdjusterReceipt: `"result"`, PilotGenerationReceipt: `"response"` }[table]);
  const floor = Prisma.sql`, ${reply} = jsonb_build_object('provenCostUsd',
    GREATEST(${costUsd}::float8, COALESCE((${reply}->>'provenCostUsd')::float8, 0)))`;
  return db.$executeRaw(Prisma.sql`
    UPDATE ${Prisma.raw(`"${table}"`)}
    SET "costUsd" = GREATEST("costUsd", ${costUsd}::float8), "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC' ${isProven ? floor : Prisma.empty}
    WHERE "id" = ${receiptId} AND "status" IN ('PENDING', 'UNRESOLVED')
  `);
}

/**
 * Keep a check's proven charge in the transaction that already holds the
 * workspace for its request, so that it waits for no lock and no connection.
 */
export async function keepCheckCost(
  tx: Prisma.TransactionClient,
  kind: CheckKind,
  receiptId: string,
  costUsd: number,
) {
  await raiseHold(tx, CHECK_TABLE[kind], receiptId, costUsd, true);
}

/**
 * Refuse a check's request unless its claim is still open. Run in the
 * transaction that holds the workspace for the request: a deletion, a settlement
 * or a close may have gone first.
 */
export async function requireOpenCheck(tx: Prisma.TransactionClient, kind: CheckKind, receiptId: string) {
  // Fails, rather than read an old copy, if either changed during the wait.
  const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT r."id"
    FROM ${Prisma.raw(`"${CHECK_TABLE[kind]}"`)} r
    JOIN "PilotBudgetReservation" b ON b."id" = r."reservationId"
    WHERE r."id" = ${receiptId} AND r."status" = 'PENDING' AND r."leaseExpiresAt" > clock_timestamp() AT TIME ZONE 'UTC'
      AND b."reconciledAt" IS NULL AND b."expiresAt" > clock_timestamp() AT TIME ZONE 'UTC'
    FOR UPDATE OF r, b
  `);
  if (rows.length === 0) throw new PilotContractError(409, "PILOT_CHECK_CLOSED", "Pilot check is no longer open");
}

/** End a check whose request was never sent, wherever a deletion left it. */
export async function endUnsentCheck(kind: CheckKind, receiptId: string) {
  const unsent = {
    where: { id: receiptId, status: { in: ["PENDING", "UNRESOLVED"] } },
    data: {
      status: "FAILED", costUsd: 0, leaseExpiresAt: null, terminalAt: new Date(),
      errorMessage: "Pilot check was no longer open, so nothing was sent",
    },
  };
  if (kind === "JUDGE") await prisma.pilotJudgeReceipt.updateMany(unsent);
  else await prisma.pilotAdjusterReceipt.updateMany(unsent);
  await prisma.pilotGenerationReceipt.updateMany(unsent);
}

/**
 * Raise what an unsettled check holds to `costUsd`, at once: this does not wait
 * for the workspace lock. One that a deletion moved is a generation receipt with
 * the same id.
 */
export async function holdCheckCost(receiptId: string, costUsd: number, isProven = false) {
  if (!Number.isFinite(costUsd)) return;
  for (const table of ["PilotJudgeReceipt", "PilotAdjusterReceipt", "PilotGenerationReceipt"] as const) {
    await raiseHold(prisma, table, receiptId, costUsd, isProven);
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
  kind: CheckKind;
  receiptId: string;
  reservationId: string;
  costUsd: number;
  errorMessage: string;
}) {
  const { receiptId, reservationId, costUsd, errorMessage } = input;
  if (!Number.isFinite(costUsd) || costUsd <= 0) return;
  const record = () => pilotPrisma.$transaction(async (tx) => {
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
