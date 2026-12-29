/**
 * RA-8455 — the one owner of what a client's answer counts for.
 *
 * A report holds one row per question (the scope, the price). `askClient` keeps
 * a lasting record beside the row: which client was asked, and exactly what
 * about. A question can be answered, and a yes counts, only while that record
 * still matches the job: the same client, the same scope or quote. The match is
 * worked out when it is read, so it doesn't depend on every way of changing a
 * job remembering to clear an old answer.
 *
 * A row with no record is from before this rule. Nobody can say who was asked or
 * what they were shown, so it can't be answered, a yes to it approves nothing,
 * and it has to be asked again.
 *
 * Changing, closing or deleting what was asked also removes the row, answered or
 * not. What it said is kept for good, in the same transaction, and the office
 * can still read it.
 *
 * Every function here that writes runs inside the write transaction, after
 * `lockReportForPricing`.
 */
import { createHash } from "node:crypto";
import type { ApprovalStatus, ApprovalType, Prisma, Scope } from "@prisma/client";
import { mutationAuditRow } from "@/lib/audit-log";
import { scopeWork } from "@/lib/estimate/scope-work";
import { approvalAmountCents } from "@/lib/portal/client-price";
import { CLIENT_APPROVAL_EVENT } from "@/lib/security-audit";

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

type QuoteLine = {
  category: string;
  description: string;
  qty: number;
  unit: string;
  rate: number;
  subtotal: number;
};
type Quote = {
  scopeId: string | null;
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
    quote.scopeId,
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
const SCOPE_CONTENT = {
  scopeType: true,
  siteVariables: true,
  labourParameters: true,
  equipmentParameters: true,
  chemicalApplication: true,
  timeCalculations: true,
  complianceNotes: true,
  assumptions: true,
  totalDuration: true,
} as const satisfies Prisma.ScopeSelect;
type ScopeContent = Pick<Scope, keyof typeof SCOPE_CONTENT>;

const scopeContent = (scope: ScopeContent) =>
  JSON.stringify(
    (Object.keys(SCOPE_CONTENT) as (keyof typeof SCOPE_CONTENT)[]).map((f) => scope[f]),
  );

/** Whether saving a scope changed what the client was asked to approve. */
export const scopeChanged = (before: ScopeContent, after: ScopeContent) =>
  scopeContent(before) !== scopeContent(after);

/** Everything on a job that a question to its client can be about. */
const SUBJECT = {
  clientId: true,
  /** The newest one, which is the one a client is asked about. */
  estimates: {
    orderBy: { createdAt: "desc" },
    take: 1,
    select: {
      status: true,
      scopeId: true,
      totalIncGST: true,
      assumptions: true,
      inclusions: true,
      exclusions: true,
      allowances: true,
      complianceStatement: true,
      disclaimer: true,
      estimatedDuration: true,
      scope: { select: SCOPE_CONTENT },
      lineItems: {
        select: {
          category: true,
          description: true,
          qty: true,
          unit: true,
          rate: true,
          subtotal: true,
        },
      },
    },
  },
  scope: { select: { id: true, ...SCOPE_CONTENT } },
} satisfies Prisma.ReportSelect;
type Subject = Prisma.ReportGetPayload<{ select: typeof SUBJECT }>;

/** The scope or quote as it stands, in a form that can be compared. */
function contentOf(approvalType: string, subject: Subject): string | null {
  const estimate = subject.estimates[0];
  const about =
    approvalType === "SCOPE_OF_WORK"
      ? subject.scope && [subject.scope.id, scopeContent(subject.scope)]
      : estimate && [quoteContent(estimate), estimate.scope && scopeContent(estimate.scope)];
  return about ? createHash("sha256").update(JSON.stringify(about)).digest("hex") : null;
}

/** What `askClient` keeps about one question, for good. */
type Asked = {
  reportId: string;
  approvalType: ApprovalType;
  clientId: string | null;
  amount: number | null;
  content: string;
  /** The work the client is shown, for a scope. */
  work: string[] | null;
};

const askedId = (approvalId: string) => `client-asked:${approvalId}`;

async function askedRecords(db: ApprovalReader, approvalIds: string[]) {
  const events = await db.securityEvent.findMany({
    where: { id: { in: approvalIds.map(askedId) } },
    select: { id: true, details: true },
    take: approvalIds.length,
  });
  const byId = new Map(events.map((e) => [e.id, e.details]));
  return new Map(
    approvalIds.map((id) => {
      const details = byId.get(askedId(id));
      return [id, details ? (JSON.parse(details).metadata as Asked) : null] as const;
    }),
  );
}

type ApprovalReader = Pick<Prisma.TransactionClient, "reportApproval" | "securityEvent">;

/** The same client, and the scope or quote exactly as it was put to them. */
const stillWhatWasAsked = (
  approvalType: string,
  subject: Subject,
  asked: Asked | null | undefined,
): asked is Asked =>
  asked != null &&
  asked.clientId === subject.clientId &&
  asked.content === contentOf(approvalType, subject);

/** Whether a request is one the client can answer now. */
function canBeAnswered(
  request: { approvalType: string; status: string; amount: number | null },
  subject: Subject,
  asked: Asked | null | undefined,
): boolean {
  return (
    request.status === "PENDING" &&
    stillWhatWasAsked(request.approvalType, subject, asked) &&
    (request.approvalType === "SCOPE_OF_WORK" ||
      priceStillStands(request.amount, subject.estimates[0]))
  );
}

/**
 * The requests on these reports that the client can answer now. `clientId` is
 * the client reading them: a report that has just moved to someone else is left
 * out.
 */
export async function openClientRequests(
  db: ApprovalReader,
  reportIds: string[],
  clientId?: string,
) {
  if (reportIds.length === 0) return [];
  // ra-query-ok: a report holds at most one row per approval type
  const rows = await db.reportApproval.findMany({
    where: {
      reportId: { in: reportIds },
      status: "PENDING",
      ...(clientId && { report: { clientId } }),
    },
    select: {
      id: true,
      reportId: true,
      approvalType: true,
      status: true,
      amount: true,
      report: { select: SUBJECT },
    },
  });
  if (rows.length === 0) return [];
  const asked = await askedRecords(db, rows.map((row) => row.id));
  return rows
    .filter((row) => canBeAnswered(row, row.report, asked.get(row.id)))
    .map(({ id, reportId, approvalType }) => ({ id, reportId, approvalType }));
}

/**
 * The questions on one report, each with what is known of what was asked.
 * `mine` is true when this report's client is the one who was asked, false when
 * it was someone else, and null when it is from before that was recorded.
 *
 * `clientId` is the client reading them. It is asked for again here, because the
 * report can move to someone else after the page's own check.
 */
export async function reportQuestions(db: ApprovalReader, reportId: string, clientId?: string) {
  // ra-query-ok: a report holds at most one row per approval type
  const rows = await db.reportApproval.findMany({
    where: { reportId, ...(clientId && { report: { clientId } }) },
    orderBy: { createdAt: "desc" },
    include: { report: { select: SUBJECT } },
  });
  const asked = await askedRecords(db, rows.map((row) => row.id));
  return rows.map(({ report, ...approval }) => {
    const record = asked.get(approval.id) ?? null;
    return {
      approval,
      mine: record && record.clientId === report.clientId,
      work: record?.work ?? null,
      open: canBeAnswered(approval, report, record),
      /** A yes to a price that can no longer approve the quote it was asked for. */
      lapsed:
        approval.approvalType === "COST_ESTIMATE" &&
        approval.status === "APPROVED" &&
        OPEN_ESTIMATE.has(report.estimates[0]?.status ?? "") &&
        !(
          stillWhatWasAsked(approval.approvalType, report, record) &&
          priceStillStands(approval.amount, report.estimates[0])
        ),
    };
  });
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

const RETIRED = "report.approval.retire";

/** A lasting record. `lib/cron/cleanup.ts` never clears this event type. */
const lasting = (id: string, input: Parameters<typeof mutationAuditRow>[0]) => ({
  ...mutationAuditRow(input),
  id,
  eventType: CLIENT_APPROVAL_EVENT,
});

/**
 * What was asked has changed or gone, so the request and any answer to it go
 * too, and what it said is kept for good. Returns it, or null when there was
 * none. `only` limits it to rows in those states.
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
    data: lasting(`client-retired:${id}`, {
      resource: "report-approval",
      resourceId: id,
      verb: "DELETE",
      action: RETIRED,
      actorUserId,
      metadata: { reportId, ...retired },
    }),
  });
  return retired;
}

/** Earlier answers on a report, newest first, for the office. */
export async function retiredAnswers(db: ApprovalReader, reportId: string) {
  const events = await db.securityEvent.findMany({
    where: {
      eventType: CLIENT_APPROVAL_EVENT,
      AND: [
        { details: { contains: `"action":"${RETIRED}"` } },
        { details: { contains: `"reportId":${JSON.stringify(reportId)}` } },
      ],
    },
    orderBy: { createdAt: "desc" },
    take: 50,
    select: { id: true, details: true, createdAt: true },
  });
  return events
    .map((e) => {
      const { reportId: _report, ...said } = JSON.parse(e.details ?? "{}")
        .metadata as RetiredAnswer & { reportId: string };
      return { id: e.id, ...said, retiredAt: e.createdAt };
    })
    .filter((a) => a.status !== "PENDING");
}

/** The report now belongs to a client who was never asked any of it. */
export async function retireAnswersForNewClient(
  tx: Prisma.TransactionClient,
  reportId: string,
  actorUserId: string,
): Promise<void> {
  await retireClientAnswer(tx, reportId, "SCOPE_OF_WORK", actorUserId);
  await retireClientAnswer(tx, reportId, "COST_ESTIMATE", actorUserId);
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
  const subject = await tx.report.findUniqueOrThrow({
    where: { id: reportId },
    select: SUBJECT,
  });
  const asked = (await askedRecords(tx, [row.id])).get(row.id);
  if (row.status !== "PENDING") {
    // The same answer again is a retry whose first reply was lost. Only the
    // client who was asked can be retrying: anyone else would be shown it.
    return asked?.clientId === subject.clientId &&
      row.status === status &&
      row.clientComments === clientComments
      ? ({ approval: row, replayed: true } as const)
      : refuse("This request has already been answered. It has to be asked again to change it");
  }
  if (!canBeAnswered(row, subject, asked)) {
    return refuse("This can't be answered as it stands. It has to be asked again first");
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
  const subject = await tx.report.findUniqueOrThrow({
    where: { id: reportId },
    select: SUBJECT,
  });
  const content = contentOf(approvalType, subject);
  if (content === null) {
    return { nothingToAsk: "Save it before asking the client to approve it" } as const;
  }
  let work: string[] | null = null;
  if (approvalType === "SCOPE_OF_WORK") {
    const shown = scopeWork(subject.scope!);
    if (!shown.complete) {
      return {
        nothingToAsk:
          "The client is shown the work before they approve it, and this scope is missing some. Check its labour hours, equipment and treatments, save it, then ask again",
      } as const;
    }
    work = shown.lines;
  }
  await retireClientAnswer(tx, reportId, approvalType, actorUserId);
  const approval = await tx.reportApproval.create({
    data: { reportId, approvalType, status: "PENDING", amount },
  });
  const metadata: Asked = {
    reportId,
    approvalType,
    clientId: subject.clientId,
    amount,
    content,
    work,
  };
  await tx.securityEvent.create({
    data: lasting(askedId(approval.id), {
      resource: "report-approval",
      resourceId: approval.id,
      verb: "CREATE",
      action: "report.approval.ask",
      actorUserId,
      metadata,
    }),
  });
  return { approval } as const;
}

/**
 * Whether a yes is to the quote as it stands, from the client it is for now. One
 * from before RA-8455 has no record of either, so it never is.
 */
export async function yesIsToThisQuote(
  tx: Prisma.TransactionClient,
  answer: { id: string; reportId: string },
): Promise<boolean> {
  const asked = (await askedRecords(tx, [answer.id])).get(answer.id);
  if (!asked) return false;
  const subject = await tx.report.findUniqueOrThrow({
    where: { id: answer.reportId },
    select: SUBJECT,
  });
  return stillWhatWasAsked("COST_ESTIMATE", subject, asked);
}
