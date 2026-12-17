/**
 * Scope Variation Compliance Gate — RA-1136b
 *
 * Insurer approval practice: a variation to the approved scope is approved
 * before the extra work proceeds. (The General Insurance Code of Practice
 * 2020 has no scope-variation clause; Part 5 covers service suppliers.)
 * Blocks inspection submission when any scope variation is still PENDING approval.
 *
 * Distinct from the invoice-line-item variations system (/api/invoices/[id]/variations/).
 * This gate operates on ScopeVariation records tied to an Inspection.
 */

import { prisma } from "@/lib/prisma";

export type ScopeVariationGateResult = {
  canSubmit: boolean;
  pendingCount: number;
  blockers: string[];
};

export async function checkScopeVariationGate(
  inspectionId: string,
): Promise<ScopeVariationGateResult> {
  const pending = await prisma.scopeVariation.findMany({
    where: { inspectionId, status: "PENDING" },
    select: { id: true, reason: true, costDeltaCents: true },
    take: 50,
  });

  return {
    canSubmit: pending.length === 0,
    pendingCount: pending.length,
    blockers: pending.map(
      (v) =>
        `Variation pending approval: ${v.reason} (delta: $${(v.costDeltaCents / 100).toFixed(2)})`,
    ),
  };
}
