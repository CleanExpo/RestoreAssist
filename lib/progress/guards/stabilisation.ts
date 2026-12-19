/**
 * Stabilisation-stage guards.
 *
 * Board evidence contract (00-board-minutes.md §5.2):
 *
 *  STABILISATION_ACTIVE → STABILISATION_COMPLETE (attest_stabilisation)
 *    - Every action on the job's own make-safe list closed (completed=true)
 *      OR explicitly applicable=false. RA-8327: the list follows the claim
 *      type (judgeMakeSafe); a missing row is open, and rows kept from the
 *      other list are history that never blocks.
 *    - SwmsDraft.signedAt not null
 *    - No open HIGH/CRITICAL WHSIncident on the inspection
 *
 *  STABILISATION_ACTIVE → WHS_HOLD (whs_incident_raised)
 *    - At least one HIGH/CRITICAL WHSIncident with status=OPEN
 *
 *  WHS_HOLD → STABILISATION_ACTIVE (whs_cleared)
 *    - No open HIGH/CRITICAL WHSIncident
 */

import type { PrismaClient } from "@prisma/client";
import { loadMakeSafeCompletion } from "@/lib/compliance/make-safe-list";
import { isSwmsSigned, loadSwmsSignature } from "@/lib/swms/sign-swms";
import type { GuardFn } from "./types";

type Db = Pick<
  PrismaClient,
  | "makeSafeAction"
  | "inspection"
  | "fireSmokeDamageAssessment"
  | "swmsDraft"
  | "wHSIncident"
  | "inspectionPhoto"
>;

export const attestStabilisationGuard: GuardFn = async (db, ctx) => {
  if (!ctx.inspectionId) {
    return {
      passed: false,
      reason: "attest_stabilisation requires a linked Inspection",
      snapshot: { reason: "no_inspection" },
    };
  }
  const prisma = db as Db;

  const [makeSafe, swms, whs] = await Promise.all([
    loadMakeSafeCompletion(ctx.inspectionId, { db: prisma }),
    // RA-8798: the SWMS owner answers "is it signed"; no second copy here.
    loadSwmsSignature(prisma, ctx.inspectionId),
    prisma.wHSIncident.findMany({
      where: {
        inspectionId: ctx.inspectionId,
        severity: { in: ["HIGH", "CRITICAL"] },
        status: "OPEN",
      },
      select: { id: true, severity: true },
      // Fail-closed presence check (blocks on length > 0): a bound only caps
      // the reported count, never flips the decision.
      take: 500,
    }),
  ]);

  const unsafe = makeSafe.open;
  if (unsafe.length > 0) {
    return {
      passed: false,
      reason: `Applicable MakeSafeAction(s) not completed: ${unsafe
        .map((m) => m.action)
        .join(", ")}`,
      snapshot: {
        unclosed: unsafe,
        makeSafeList: makeSafe.kind,
        makeSafeCount: makeSafe.items.length,
      },
    };
  }

  if (!isSwmsSigned(swms)) {
    return {
      passed: false,
      reason: "SwmsDraft must be signed before stabilisation attestation",
      snapshot: { swms: swms ?? null },
    };
  }

  if (whs.length > 0) {
    return {
      passed: false,
      reason: `${whs.length} open HIGH/CRITICAL WHSIncident(s) must be resolved first`,
      snapshot: { openWhsIncidents: whs },
    };
  }

  // RA-1389 / M-14 — non-blocking soft check: photo coverage on the
  // inspection. SOFT classification per gate-policy.ts. Recorded but
  // does not block; surfaces in M-15 governance dashboard.
  const photoCount = await prisma.inspectionPhoto.count({
    where: { inspectionId: ctx.inspectionId },
  });
  const softGaps: string[] = [];
  if (photoCount === 0) {
    softGaps.push("evidence.photo.coverage");
  }

  return {
    passed: true,
    snapshot: {
      makeSafeList: makeSafe.kind,
      makeSafeActions: makeSafe.items,
      // Kept from the other list: recorded for the audit, never counted.
      makeSafeHistory: makeSafe.history.map((m) => ({
        action: m.action,
        completed: m.completed,
        applicable: m.applicable,
      })),
      swmsId: swms.id,
      swmsSignedAt: swms.signedAt,
      openWhsIncidents: 0,
      photoCount,
    },
    softGaps: softGaps.length > 0 ? softGaps : undefined,
  };
};

export const whsIncidentRaisedGuard: GuardFn = async (db, ctx) => {
  if (!ctx.inspectionId) {
    return {
      passed: false,
      reason: "whs_incident_raised requires a linked Inspection",
      snapshot: {},
    };
  }
  const prisma = db as Db;
  const open = await prisma.wHSIncident.findMany({
    where: {
      inspectionId: ctx.inspectionId,
      severity: { in: ["HIGH", "CRITICAL"] },
      status: "OPEN",
    },
    select: { id: true, severity: true },
    // Presence check (length === 0); a bound never changes whether at least
    // one open incident exists.
    take: 500,
  });
  if (open.length === 0) {
    return {
      passed: false,
      reason:
        "whs_incident_raised requires at least one open HIGH/CRITICAL WHSIncident on this inspection",
      snapshot: {},
    };
  }
  return {
    passed: true,
    snapshot: { openWhsIncidents: open },
  };
};

export const whsClearedGuard: GuardFn = async (db, ctx) => {
  if (!ctx.inspectionId) {
    return {
      passed: false,
      reason: "whs_cleared requires a linked Inspection",
      snapshot: {},
    };
  }
  const prisma = db as Db;
  const stillOpen = await prisma.wHSIncident.findMany({
    where: {
      inspectionId: ctx.inspectionId,
      severity: { in: ["HIGH", "CRITICAL"] },
      // Under review or escalated is still unresolved, as it is for a close.
      status: { not: "CLOSED" },
    },
    select: { id: true, severity: true },
    // Fail-closed: blocks on length > 0, so a bound only caps the reported
    // count, never lets a still-open incident clear the hold.
    take: 500,
  });
  if (stillOpen.length > 0) {
    return {
      passed: false,
      reason: `Cannot clear WHS hold — ${stillOpen.length} HIGH/CRITICAL incident(s) still unresolved`,
      snapshot: { stillOpen },
    };
  }
  return {
    passed: true,
    snapshot: { clearedAt: new Date().toISOString() },
  };
};
