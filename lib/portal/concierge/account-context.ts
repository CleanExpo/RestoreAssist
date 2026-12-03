import type { PrismaClient } from "@prisma/client";

type ClientDb = Pick<PrismaClient, "report" | "reportApproval">;

/**
 * Minimal, client-scoped facts for signed-in portal users — no addresses, no money.
 */
export async function buildClientAccountContext(
  prisma: ClientDb,
  clientId: string,
): Promise<string> {
  const [reportCount, pendingApprovals] = await Promise.all([
    prisma.report.count({ where: { clientId } }),
    prisma.reportApproval.count({
      where: {
        status: "PENDING",
        report: { clientId },
      },
    }),
  ]);

  const lines = [
    `Published reports visible to this account: ${reportCount}.`,
  ];
  if (pendingApprovals > 0) {
    lines.push(
      `Reports waiting for your approval or signature: ${pendingApprovals}. Open each report from /portal to respond.`,
    );
  } else {
    lines.push("No pending approvals are recorded for this account right now.");
  }
  return lines.join("\n");
}