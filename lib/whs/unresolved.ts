/**
 * RA-8808 — the one owner of "which WHS incidents still hold a claim".
 *
 * An incident is resolved only when it is CLOSED. Under review and requires
 * escalation are both unresolved, and so is any status this code does not
 * know: the filter excludes CLOSED instead of listing the open ones, so a new
 * or mistyped status holds the claim rather than letting it through.
 */
export const RESOLVED_WHS_STATUS = "CLOSED";

export const CLAIM_BLOCKING_SEVERITIES = ["HIGH", "CRITICAL"] as const;

/** Prisma filter for the incidents that must stop a claim step. */
export function unresolvedBlockingIncidents(inspectionId: string) {
  return {
    inspectionId,
    severity: { in: [...CLAIM_BLOCKING_SEVERITIES] },
    status: { not: RESOLVED_WHS_STATUS },
  };
}
