/**
 * RA-8011 Slice C (D5): the jobs a lead can be won into, for the board's
 * "Won" picker. Read only (contract check B11).
 *
 * The same rule PATCH /api/leads/[id] enforces when it links a job: the job's
 * client is the lead's client, and the job is in the caller's job reach. So
 * the picker never offers a job the save would refuse for reach. Jobs already
 * won into another lead are left out too (the save would refuse them as
 * taken). Newest first, at most 50, and each row carries only what a person
 * needs to choose: the job number, the address and the date.
 */
import { prisma } from "@/lib/prisma";
import {
  isPlatformReach,
  resolveInspectionReach,
  resolveLeadReach,
  type SessionLike,
} from "@/lib/auth/assert-tenancy";
import { parseLeadId } from "./lead-input";
import {
  leadNotFound,
  logOperator,
  reachFailure,
  storeFailure,
  type LeadOutcome,
} from "./lead-service";

export type LeadJobChoice = {
  id: string;
  inspectionNumber: string;
  propertyAddress: string;
  createdAt: string;
};

export const LEAD_JOB_CHOICES_MAX = 50;

export async function listLeadJobChoices(
  session: SessionLike | null,
  id: string,
): Promise<LeadOutcome<{ jobs: LeadJobChoice[] }>> {
  const reach = await resolveLeadReach(session);
  if (!reach.ok) return reachFailure(reach);
  const jobReach = await resolveInspectionReach(session);
  if (!jobReach.ok) return reachFailure(jobReach);
  const leadId = parseLeadId(id);
  if (!leadId) return leadNotFound();

  let jobs;
  try {
    const lead = await prisma.lead.findFirst({
      where: { AND: [{ id: leadId }, reach.data] },
      select: { clientId: true },
    });
    if (!lead) return leadNotFound();
    jobs = await prisma.inspection.findMany({
      where: {
        AND: [
          jobReach.data,
          { clientId: lead.clientId },
          { OR: [{ lead: null }, { lead: { id: leadId } }] },
        ],
      },
      select: { id: true, inspectionNumber: true, propertyAddress: true, createdAt: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: LEAD_JOB_CHOICES_MAX,
    });
  } catch (err) {
    return storeFailure(err, "jobs-read");
  }

  if (isPlatformReach(reach)) {
    logOperator("read", { userId: session?.user?.id ?? "", leadId, action: "jobs" });
  }
  return {
    ok: true,
    data: {
      jobs: jobs.map((job) => ({
        id: job.id,
        inspectionNumber: job.inspectionNumber,
        propertyAddress: job.propertyAddress,
        createdAt: job.createdAt.toISOString(),
      })),
    },
  };
}
