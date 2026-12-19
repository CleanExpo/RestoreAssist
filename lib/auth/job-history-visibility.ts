/**
 * RA-8066 / RA-8494 — the one owner of what a caller who may not see money
 * receives of a job's history.
 *
 * `redactMoney` strips money by key name. A history row can give away money
 * state by existing at all (an invoice was raised, a payment landed), so
 * history is chosen by an allow-list instead: a new kind of event is withheld
 * from a technician until it is listed here.
 *
 * Job and claim lifecycle STATUS is not withheld; a technician sees that a job
 * is in billing or closed. Invoice records, ids, numbers, amounts, payment
 * evidence and invoice or payment events are.
 *
 * Callers decide `seesMoney` with `canSeeMoney` (lib/auth/redact-money.ts).
 */
import type { Prisma } from "@prisma/client";

/** Audit rows a technician may read, by the record type the row is about. */
const FIELD_WORK_ENTITY_TYPES = [
  "AffectedArea",
  "Classification",
  "Client",
  "ClientPortalAccount",
  "CostEstimate",
  "EnvironmentalData",
  "EvidenceItem",
  "Inspection",
  "InspectionPhoto",
  "MoistureReading",
  "MouldRemediationAssessment",
  "Report",
  "ScopeItem",
  "SiteVisit",
  "SketchUnderlayExtraction",
  "SketchUnderlayReference",
  "StorageRestoreJob",
  "VoiceCopilotSession",
];

/** Rows with no record type that a technician may still read. */
const FIELD_WORK_UNTYPED_ACTIONS = [
  "AI_GENERATED_CLOSE_SUMMARY",
  "JOB_HANDED_OVER",
];

/**
 * An audit-row filter for this caller. It goes into the query itself, so a
 * withheld row is neither returned, counted nor reachable through a filter.
 */
export function auditRowsFor(
  where: Prisma.AuditLogWhereInput,
  seesMoney: boolean,
): Prisma.AuditLogWhereInput {
  if (seesMoney) return where;
  return {
    AND: [
      where,
      {
        OR: [
          { entityType: { in: FIELD_WORK_ENTITY_TYPES } },
          { entityType: null, action: { in: FIELD_WORK_UNTYPED_ACTIONS } },
        ],
      },
    ],
  };
}

/** The claim record fields a technician receives: who, when and lifecycle status. */
const FIELD_WORK_CLAIM_FIELDS = [
  "id",
  "reportId",
  "inspectionId",
  "currentState",
  "previousState",
  "version",
  "primaryTechnicianId",
  "primaryManagerId",
  "managerReviewRequired",
  "createdAt",
  "updatedAt",
  "closedAt",
];

/** The same for one transition. No evidence snapshot, receipts or gate gaps. */
const FIELD_WORK_TRANSITION_FIELDS = [
  "id",
  "claimProgressId",
  "transitionKey",
  "fromState",
  "toState",
  "actorUserId",
  "actorRole",
  "actorName",
  "transitionedAt",
];

function only<T extends object>(row: T, fields: string[]): Partial<T> {
  return Object.fromEntries(
    Object.entries(row).filter(([name]) => fields.includes(name)),
  ) as Partial<T>;
}

/**
 * A claim progress answer for this caller. Without money only the named
 * fields are sent, so evidence snapshots, accounting receipts and any column
 * added later stay behind.
 */
export function claimFor<P extends object, R extends object>(
  data: { progress: P; recentTransitions: R[] },
  seesMoney: boolean,
): { progress: Partial<P>; recentTransitions: Partial<R>[] } {
  if (seesMoney) return data;
  return {
    progress: only(data.progress, FIELD_WORK_CLAIM_FIELDS),
    recentTransitions: data.recentTransitions.map(fieldWorkTransition),
  };
}

export function fieldWorkTransition<R extends object>(row: R): Partial<R> {
  return only(row, FIELD_WORK_TRANSITION_FIELDS);
}

/**
 * A job record for a caller without money: the stored archive keys are blanked,
 * because both archives hold the priced report and the whole audit log.
 */
export function withoutPackageKeys<T extends object>(job: T): T {
  return {
    ...job,
    closePackageStorageKey: null,
    handoverPackageStorageKey: null,
  };
}
