/**
 * Hard Floor add-on — read side of persistence.
 *
 * Maps the HardFloorRecord / HardFloorVisit tables onto the pure domain
 * record in ./walkthrough, so nextStep, missingCaptures and the maintenance
 * loop run on stored data. Read-only in this slice: writes wait for the
 * add-on's billing SKU (a founder pricing decision) and the production
 * migration (owner-gated, RULES.md 29).
 *
 * Tenancy: every query is scoped by the caller's already-resolved
 * workspaceId. A record id from another workspace reads as not found.
 */

import { prisma } from "@/lib/prisma";
import type { TrafficLevel, WalkthroughStepId } from "./types";
import type { HardFloorClientRecord, VisitRecord } from "./walkthrough";
import { WALKTHROUGH_STEPS } from "./walkthrough";

/** A site rarely passes a few visits a year; 120 covers ten years monthly. */
export const MAX_VISITS_READ = 120;
export const MAX_RECORDS_PER_CLIENT = 50;

const STEP_IDS = new Set<string>(WALKTHROUGH_STEPS.map((s) => s.id));
const TRAFFIC = new Set<string>(["high", "medium", "low"]);

export interface StoredVisitRow {
  visitNumber: number;
  startedAt: Date;
  completedSteps: string[];
  captures: unknown;
}

export interface StoredRecordRow {
  id: string;
  clientId: string;
  siteLabel: string;
  traffic: string;
  visits: StoredVisitRow[];
}

/**
 * Pure: stored rows to the domain record. Rejects anything the walkthrough
 * could not have written (unknown step ids, unknown traffic, captures that are
 * not an object, gaps in visit numbers) rather than passing it through.
 */
export function toDomainRecord(row: StoredRecordRow): HardFloorClientRecord {
  if (!TRAFFIC.has(row.traffic)) {
    throw new Error(`Hard Floor record ${row.id}: unknown traffic "${row.traffic}"`);
  }
  const visits = [...row.visits].sort((a, b) => a.visitNumber - b.visitNumber);
  visits.forEach((v, i) => {
    if (v.visitNumber !== i + 1) {
      throw new Error(`Hard Floor record ${row.id}: visit ${i + 1} is missing`);
    }
  });
  return {
    clientId: row.clientId,
    siteId: row.siteLabel,
    traffic: row.traffic as TrafficLevel,
    visits: visits.map((v): VisitRecord => {
      const unknown = v.completedSteps.filter((s) => !STEP_IDS.has(s));
      if (unknown.length > 0) {
        throw new Error(`Hard Floor record ${row.id}: unknown step ${unknown.join(", ")}`);
      }
      if (v.captures === null || typeof v.captures !== "object" || Array.isArray(v.captures)) {
        throw new Error(`Hard Floor record ${row.id}: visit ${v.visitNumber} captures are not an object`);
      }
      return {
        visitNumber: v.visitNumber,
        startedAt: v.startedAt.toISOString(),
        completedSteps: v.completedSteps as WalkthroughStepId[],
        captures: v.captures as Record<string, unknown>,
      };
    }),
  };
}

const RECORD_SELECT = {
  id: true,
  clientId: true,
  siteLabel: true,
  traffic: true,
  visits: {
    orderBy: { visitNumber: "asc" as const },
    take: MAX_VISITS_READ,
    select: { visitNumber: true, startedAt: true, completedSteps: true, captures: true },
  },
};

/** One record in the caller's workspace, or null (also null for another workspace's id). */
export async function getHardFloorRecord(
  workspaceId: string,
  recordId: string,
): Promise<(HardFloorClientRecord & { id: string }) | null> {
  const row = await prisma.hardFloorRecord.findFirst({
    where: { id: recordId, workspaceId },
    select: RECORD_SELECT,
  });
  return row ? { id: row.id, ...toDomainRecord(row) } : null;
}

/** A client's records in the caller's workspace, newest first, bounded. */
export async function listHardFloorRecordsForClient(
  workspaceId: string,
  clientId: string,
): Promise<Array<HardFloorClientRecord & { id: string }>> {
  const rows = await prisma.hardFloorRecord.findMany({
    where: { workspaceId, clientId },
    orderBy: { createdAt: "desc" },
    take: MAX_RECORDS_PER_CLIENT,
    select: RECORD_SELECT,
  });
  return rows.map((row) => ({ id: row.id, ...toDomainRecord(row) }));
}
