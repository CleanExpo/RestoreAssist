import type { ApprovalType, Prisma } from "@prisma/client";
import { askClient } from "@/lib/estimate/client-approval";

/** A saved scope with work in it, as the scope page stores one. */
export const SCOPE = {
  id: "s_1",
  scopeType: "WATER",
  siteVariables: null,
  labourParameters: JSON.stringify({ roles: [{ role: "Lead Tech", rate: 75, hours: 12 }] }),
  equipmentParameters: null,
  chemicalApplication: null,
  timeCalculations: null,
  complianceNotes: null,
  assumptions: null,
  totalDuration: 3,
};
export const QUOTE = {
  status: "CLIENT_REVIEW",
  scopeId: "s_1",
  totalIncGST: 2677.14,
  assumptions: null,
  inclusions: null,
  exclusions: null,
  allowances: null,
  complianceStatement: null,
  disclaimer: null,
  estimatedDuration: null,
  scope: SCOPE,
  lineItems: [],
};
export const job = () => ({
  clientId: "c_1" as string | null,
  scope: { ...SCOPE },
  estimates: [{ ...QUOTE }],
});

/** Puts a question to the client with the real `askClient`, and hands back what it stored. */
export async function asked(
  approvalType: ApprovalType,
  about = job(),
  amount = approvalType === "COST_ESTIMATE" ? about.estimates[0].totalIncGST : null,
  id = "ap_1",
) {
  let record: { id: string; details: string } | undefined;
  const outcome = await askClient(
    {
      report: { findUniqueOrThrow: async () => about },
      reportApproval: {
        findUnique: async () => null,
        create: async ({ data }: { data: object }) => ({
          id,
          clientComments: null,
          respondedAt: null,
          ...data,
        }),
      },
      securityEvent: {
        create: async ({ data }: { data: { id: string; details: string } }) => {
          record = data;
        },
      },
    } as unknown as Prisma.TransactionClient,
    "r_1",
    approvalType,
    amount,
    "u_office",
  );
  if (outcome.approval === undefined || !record) throw new Error(outcome.nothingToAsk);
  return { row: outcome.approval, record };
}
