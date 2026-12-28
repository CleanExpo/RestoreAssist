/**
 * RA-8455 — the one owner of what a client's answer counts for.
 *
 * A report holds one row per question (the scope, the price). The row belongs
 * to exactly what the client was asked: asking again makes a new row, an answer
 * must name the row it saw, and changing, closing or deleting what was asked
 * removes the row, answered or not. So a yes on file is always a yes to the
 * scope or price as it stands. What a removed row said is kept in the audit log,
 * written in the same transaction, so it can't be lost.
 *
 * Every function here runs inside the write transaction, after
 * `lockReportForPricing`.
 */
import type { ApprovalStatus, ApprovalType, Prisma, Scope } from "@prisma/client";
import { mutationAuditRow } from "@/lib/audit-log";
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
    asked > 0 &&
    estimate != null &&
    OPEN_ESTIMATE.has(estimate.status) &&
    asked === approvalAmountCents(estimate.totalIncGST)
  );
}

/** What a report must hold for a request on it to still mean something. */
export const ASKED_ABOUT = {
  /** The newest one, which is the one a client is asked about. */
  estimates: {
    orderBy: { createdAt: "desc" },
    take: 1,
    select: { status: true, totalIncGST: true },
  },
  scope: { select: { id: true } },
} satisfies Prisma.ReportSelect;

/** Whether a request is one the client can answer now. */
export function canBeAnswered(
  request: { approvalType: string; status: string; amount: number | null },
  report: { estimates: PricedEstimate[]; scope: { id: string } | null },
): boolean {
  if (request.status !== "PENDING") return false;
  if (request.approvalType === "SCOPE_OF_WORK") return report.scope !== null;
  return request.amount === null || priceStillStands(request.amount, report.estimates[0]);
}

/** The requests on these reports that the client can answer now. */
export async function openClientRequests(
  db: Pick<Prisma.TransactionClient, "reportApproval">,
  reportIds: string[],
) {
  if (reportIds.length === 0) return [];
  // ra-query-ok: a report holds at most one row per approval type
  const rows = await db.reportApproval.findMany({
    where: { reportId: { in: reportIds }, status: "PENDING" },
    select: {
      id: true,
      reportId: true,
      approvalType: true,
      status: true,
      amount: true,
      report: { select: ASKED_ABOUT },
    },
  });
  return rows
    .filter((row) => canBeAnswered(row, row.report))
    .map(({ id, reportId, approvalType }) => ({ id, reportId, approvalType }));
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
 * too, and what it said goes to the audit log. Returns it, or null when there
 * was none. `only` limits it to rows in those states.
 */
export async function retireClientAnswer(
  tx: Prisma.TransactionClient,
  reportId: string,
  approvalType: ApprovalType,
  actorUserId: string,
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
  await tx.securityEvent.create({
    data: mutationAuditRow({
      resource: "report-approval",
      resourceId: id,
      verb: "DELETE",
      action: "report.approval.retire",
      actorUserId,
      metadata: { reportId, ...retired },
    }),
  });
  return retired;
}

/**
 * A scope that changed or went takes the question about it away, and the one
 * about a price built on it. Call it before a scope is deleted, while its
 * estimate still names it.
 */
export async function retireAnswersToScope(
  tx: Prisma.TransactionClient,
  reportId: string,
  scopeId: string,
  actorUserId: string,
): Promise<void> {
  await retireClientAnswer(tx, reportId, "SCOPE_OF_WORK", actorUserId);
  const priced = await tx.estimate.findFirst({
    where: { reportId, scopeId },
    select: { id: true },
  });
  if (priced) await retireClientAnswer(tx, reportId, "COST_ESTIMATE", actorUserId);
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
  if (approvalType === "COST_ESTIMATE" && row.amount === null && status === "APPROVED") {
    return refuse("There is no price on this request, so it can't be approved. Ask for the price first");
  }
  const report = await tx.report.findUniqueOrThrow({
    where: { id: reportId },
    select: ASKED_ABOUT,
  });
  if (!canBeAnswered(row, report)) {
    return refuse("This is being updated. It will be asked again once it is ready");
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
 * Put the scope or the price to the client, in place of any earlier request.
 */
export async function askClient(
  tx: Prisma.TransactionClient,
  reportId: string,
  approvalType: ApprovalType,
  amount: number | null,
  actorUserId: string,
) {
  await retireClientAnswer(tx, reportId, approvalType, actorUserId);
  const approval = await tx.reportApproval.create({
    data: { reportId, approvalType, status: "PENDING", amount },
  });
  await tx.securityEvent.create({
    data: mutationAuditRow({
      resource: "report-approval",
      resourceId: approval.id,
      verb: "CREATE",
      action: ASKED,
      actorUserId,
      metadata: { reportId, approvalType, amount },
    }),
  });
  return { approval };
}

const ASKED = "report.approval.ask";

/**
 * Whether a yes is to the quote as it stands. One asked for by `askClient` is:
 * changing the quote would have removed it. A yes from before RA-8455 stayed on
 * file through later changes, so it counts only if the quote hasn't been saved
 * since.
 */
export async function yesIsToThisQuote(
  tx: Prisma.TransactionClient,
  answer: { id: string; requestedAt: Date; respondedAt: Date },
  quoteUpdatedAt: Date,
): Promise<boolean> {
  if (quoteUpdatedAt <= answer.respondedAt) return true;
  const minute = 60_000;
  const asked = await tx.securityEvent.findFirst({
    where: {
      eventType: "MUTATION",
      createdAt: {
        gte: new Date(answer.requestedAt.getTime() - minute),
        lte: new Date(answer.requestedAt.getTime() + minute),
      },
      AND: [
        { details: { contains: `"resourceId":"${answer.id}"` } },
        { details: { contains: `"action":"${ASKED}"` } },
      ],
    },
    select: { id: true },
  });
  return asked !== null;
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
  complianceStatement: string | null;
  disclaimer: string | null;
  estimatedDuration: number | null;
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
    quote.complianceStatement,
    quote.disclaimer,
    quote.estimatedDuration,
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
