/**
 * Dispute and termination guards.
 *
 * Board evidence contract (00-board-minutes.md §5.2):
 *
 *  INVOICE_ISSUED → DISPUTED (raise_dispute)
 *    - Evidence not checked at this layer (API-route enforces
 *      disputeReason ≥ 20 chars + EvidenceItem reference). Guard just
 *      confirms the state transition is valid.
 *
 *  DISPUTED → INVOICE_ISSUED (dispute_resolved)
 *    - No DB gate — lawyer/admin-only transition enforced by permissions.
 *
 *  DISPUTED → WITHDRAWN (write_off)
 *    - No DB gate — admin-only terminal decision.
 *
 *  INVOICE_PAID → CLOSED (close_claim)
 *    - Every invoice of the Report that is not cancelled must be PAID
 *      (belt-and-braces check over invoice guard; RA-8806: which invoices
 *      belong to the claim is owned by ./claim-invoices)
 *    - When an inspection is linked (directly, or through the report):
 *      no open WHSIncident HIGH/CRITICAL, no PENDING ScopeVariation, and
 *      once a drying goal exists, the latest goal must be met with valid
 *      baseline and monitoring readings. Sign-off belongs to DRYING_CERTIFIED.
 *      These checks are shared with the Close Job route via ./close-readiness.
 *    - With no linked inspection those checks have nothing to read (all
 *      inspection-keyed), so the claim closes on settlement alone
 *
 *  any non-terminal → WITHDRAWN (withdraw)
 *    - State-machine already enforces NON_WITHDRAWABLE_STATES; no DB gate.
 */

import type { GuardFn } from "./types";
import { loadClaimInvoices, settlementForClose } from "./claim-invoices";
import type { PrismaClient } from "@prisma/client";
import { closeReadinessChecks } from "./close-readiness";

type InspectionDb = Pick<PrismaClient, "inspection">;



export const raiseDisputeGuard: GuardFn = async (_db, _ctx) => {
  // Evidence + reason enforced at API layer (min 20 char reason +
  // EvidenceItem reference). Guard is a pass-through so the service
  // layer records the transition with an empty snapshot.
  return { passed: true, snapshot: { gate: "api_layer" } };
};

export const disputeResolvedGuard: GuardFn = async (_db, _ctx) => {
  return { passed: true, snapshot: { gate: "permissions_only" } };
};

export const writeOffGuard: GuardFn = async (_db, _ctx) => {
  return { passed: true, snapshot: { gate: "admin_only_decision" } };
};

export const closeClaimGuard: GuardFn = async (db, ctx) => {
  const claim = await loadClaimInvoices(db, ctx.reportId, ctx.invoiceOwnerIds);
  const settlement = await settlementForClose(db, claim);

  if (!settlement.settled) {
    return {
      passed: false,
      financial: true,
      reason: `Invoice must be PAID before claim can close: ${settlement.reason}`,
      snapshot: {
        invoiceId: settlement.invoice?.id,
        status: settlement.invoice?.status,
      },
    };
  }
  const invoice = settlement.invoices[0];

  // Progress rows may be created without an inspection link. Resolve it
  // through the report so the readiness checks still run. With no inspection
  // at all there can be no WHS incidents, variations or drying records (all
  // inspection-keyed), so the claim closes on settlement, as before.
  const inspectionId =
    ctx.inspectionId ??
    (
      await (db as InspectionDb).inspection.findFirst({
        where: { reportId: ctx.reportId },
        select: { id: true },
      })
    )?.id ??
    null;
  if (!inspectionId) {
    return {
      passed: true,
      snapshot: {
        invoiceId: invoice.id,
        status: invoice.status,
        note: "no_inspection_linked",
      },
    };
  }

  const readiness = await closeReadinessChecks(db, inspectionId);
  if (!readiness.passed) {
    return {
      passed: false,
      reason: readiness.reason,
      snapshot: { invoiceId: invoice.id, ...readiness.snapshot },
    };
  }

  return {
    passed: true,
    snapshot: {
      invoiceId: invoice.id,
      status: invoice.status,
      ...readiness.snapshot,
    },
  };
};

export const withdrawGuard: GuardFn = async (_db, _ctx) => {
  // State machine already enforces NON_WITHDRAWABLE_STATES. Admin-only
  // via permissions. No evidence gate.
  return { passed: true, snapshot: { gate: "state_machine_and_permissions" } };
};
