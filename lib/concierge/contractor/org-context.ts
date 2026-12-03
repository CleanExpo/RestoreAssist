import type { PrismaClient } from "@prisma/client";

type OrgDb = Pick<PrismaClient, "integration" | "inspection">;

/**
 * Non-sensitive org facts for concierge — connector names and job counts only.
 */
export async function buildContractorOrgContext(
  prisma: OrgDb,
  organizationId: string,
): Promise<string> {
  const orgUserScope = { user: { organizationId } };

  const [connections, openJobs] = await Promise.all([
    prisma.integration.findMany({
      where: {
        ...orgUserScope,
        status: "CONNECTED",
      },
      select: { provider: true },
      take: 10,
    }),
    prisma.inspection.count({
      where: {
        ...orgUserScope,
        status: { notIn: ["CLOSED", "ARCHIVED"] },
      },
    }),
  ]);

  const providers = [...new Set(connections.map((c) => c.provider))];
  const lines = [
    `Open inspections (approximate) in this workspace: ${openJobs}.`,
  ];
  if (providers.length > 0) {
    lines.push(
      `Connected integrations (names only): ${providers.join(", ")}. Check /dashboard/integrations/health for status.`,
    );
  } else {
    lines.push(
      "No CONNECTED integrations found for users in this workspace. Connect from /dashboard/integrations.",
    );
  }
  return lines.join("\n");
}