/**
 * RA-8455 — the one owner of what a client's answer counts for.
 *
 * A report holds one row per question (the scope, the price). The row belongs
 * to exactly what the client was asked: asking again makes a new row, an answer
 * must name the row it saw, and changing, closing or deleting what was asked
 * removes the row, answered or not. So a yes on file is always a yes to the
 * scope or price as it stands. What a removed row said goes to the audit log.
 *
 * Every function here runs inside the write transaction, after
 * `lockReportForPricing`.
 */
import type { ApprovalStatus, ApprovalType, Prisma, Scope } from "@prisma/client";
import { approvalAmountCents } from "@/lib/portal/client-price";

/** An estimate whose price can still be put to the client. */
const OPEN_ESTIMATE = new Set(["DRAFT", "INTERNAL_REVIEW", "SENT", "CLIENT_REVIEW"]);

type PricedEstimate = { status: string; totalIncGST: number | null };

/** Whether a price the client was asked about is still the estimate's price. */
export function priceStillStands(
  amount: number | null,
  estimate: PricedEstimate | null | undefined,
): boolean {
  const asked = approvalAmountCents(amount);
  return (
    asked !== null &&
    estimate != null &&
    OPEN_ESTIMATE.has(estimate.status) &&
    asked === approvalAmountCents(estimate.totalIncGST)
  );
}

const keyOf = (reportId: string, approvalType: ApprovalType) => ({
  reportId_approvalType: { reportId, approvalType },
});

export type RetiredAnswer = {
  approvalType: ApprovalType;
  status: ApprovalStatus;
  amount: number | null;
  requestedAt: Date;
  respondedAt: Date | null;
  clientComments: string | null;
};

/**
 * What was asked has changed or gone, so the request and any answer to it go
 * too. Returns what it said, for the caller's audit entry. `only` limits it to
 * rows in those states.
 */
export async function retireClientAnswer(
  tx: Prisma.TransactionClient,
  reportId: string,
  approvalType: ApprovalType,
  only?: readonly ApprovalStatus[],
): Promise<RetiredAnswer | null> {
  const row = await tx.reportApproval.findUnique({
    where: keyOf(reportId, approvalType),
    select: {
      id: true,
      approvalType: true,
      status: true,
      amount: true,
      requestedAt: true,
      respondedAt: true,
      clientComments: true,
    },
  });
  if (!row || (only && !only.includes(row.status))) return null;
  const { id, ...retired } = row;
  await tx.reportApproval.delete({ where: { id } });
  return retired;
}

/**
 * Record an answer, from the client or by the office for them. `approvalId` is
 * the request that was on their screen. Asking again gives it a new id, even at
 * the same price.
 */
export async function answerClientRequest(
  tx: Prisma.TransactionClient,
  args: {
    reportId: string;
    approvalType: ApprovalType;
    approvalId: unknown;
    status: ApprovalStatus;
    clientComments: string | null;
  },
) {
  const { reportId, approvalType, approvalId, status, clientComments } = args;
  const refuse = (refused: string) => ({ refused }) as const;

  const row = await tx.reportApproval.findUnique({ where: keyOf(reportId, approvalType) });
  if (!row) {
    return refuse("Nothing is waiting for an answer here. Refresh the page to see where it is up to");
  }
  if (approvalId !== row.id) {
    return refuse("This request has changed since you opened the page. Check it, then answer again");
  }
  if (row.status !== "PENDING") {
    // The same answer again is a retry whose first reply was lost.
    return row.status === status && row.clientComments === clientComments
      ? ({ approval: row, replayed: true } as const)
      : refuse("This request has already been answered. It has to be asked again to change it");
  }
  if (approvalType === "COST_ESTIMATE") {
    if (row.amount === null) {
      if (status === "APPROVED") {
        return refuse("There is no price on this request, so it can't be approved. Ask for the price first");
      }
    } else {
      const estimate = await tx.estimate.findFirst({
        where: { reportId },
        orderBy: { createdAt: "desc" },
        select: { status: true, totalIncGST: true },
      });
      if (!priceStillStands(row.amount, estimate)) {
        return refuse("This price is being updated. It will be asked again once it is ready");
      }
    }
  }
  const answered = await tx.reportApproval.updateMany({
    where: { id: row.id, status: "PENDING" },
    data: { status, clientComments, respondedAt: new Date() },
  });
  if (answered.count !== 1) {
    return refuse("This request has already been answered. It has to be asked again to change it");
  }
  return {
    approval: await tx.reportApproval.findUniqueOrThrow({ where: { id: row.id } }),
    replayed: false,
  } as const;
}

/**
 * Put the scope or the price to the client. Returns what an earlier request said
 * for the audit entry.
 */
export async function askClient(
  tx: Prisma.TransactionClient,
  reportId: string,
  approvalType: ApprovalType,
  amount: number | null,
) {
  const replaced = await retireClientAnswer(tx, reportId, approvalType);
  const approval = await tx.reportApproval.create({
    data: { reportId, approvalType, status: "PENDING", amount },
  });
  return { replaced, approval };
}

type QuoteLine = {
  category: string;
  description: string;
  qty: number;
  unit: string;
  rate: number;
  subtotal: number;
};
type Quote = {
  totalIncGST: number | null;
  assumptions: string | null;
  inclusions: string | null;
  exclusions: string | null;
  allowances: string | null;
  lineItems: QuoteLine[];
};

/**
 * What a client says yes to, as one comparable value. The estimate page saves
 * on every step, so a save that changes none of this keeps their answer.
 */
export function quoteContent(quote: Quote): string {
  const lines = quote.lineItems.map((l) =>
    JSON.stringify([l.category, l.description, l.qty, l.unit, l.rate, l.subtotal]),
  );
  return JSON.stringify([
    approvalAmountCents(quote.totalIncGST),
    quote.assumptions,
    quote.inclusions,
    quote.exclusions,
    quote.allowances,
    lines.sort(),
  ]);
}

/** The parts of a scope that are the scope, not who saved it or when. */
const SCOPE_CONTENT = [
  "scopeType",
  "siteVariables",
  "labourParameters",
  "equipmentParameters",
  "chemicalApplication",
  "timeCalculations",
  "complianceNotes",
  "assumptions",
  "totalDuration",
] as const;

/** Whether saving a scope changed what the client was asked to approve. */
export function scopeChanged(
  before: Pick<Scope, (typeof SCOPE_CONTENT)[number]>,
  after: Pick<Scope, (typeof SCOPE_CONTENT)[number]>,
): boolean {
  return SCOPE_CONTENT.some((field) => before[field] !== after[field]);
}
