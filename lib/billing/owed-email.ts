/**
 * Billing emails that are still owed. Each is a row in the email ledger, kept
 * in the same commit as the change it tells of (queueEmailDelivery), so that it
 * is sent whatever stops the first try.
 */
import { EmailDeliveryPending } from "@/lib/email-delivery-ledger";
import { EmailDeliveryRejected } from "@/lib/email-delivery-errors";
import { reportError } from "@/lib/observability";
import { prisma } from "@/lib/prisma";

// The retry job runs every 30 minutes. A row waits 15 minutes before its first
// turn, so the job never races the webhook's own send. A refused send then adds
// one hour of waiting for each attempt made. A turn that ended without a send
// outcome is taken again after 15 minutes. After three days a row is closed for
// a person.
const FIRST_WAIT_MS = 15 * 60 * 1000;
const WAIT_PER_ATTEMPT_MS = 60 * 60 * 1000;
const GIVE_UP_MS = 3 * 24 * 60 * 60 * 1000;
const PAGE = 200;
// Written on a row as its turn is taken. A send replaces it with its outcome.
const TURN_TAKEN = "Resend turn taken; no send outcome recorded";

/**
 * Every email of one kind still owed, longest since last touched first. All of
 * them are read, a page at a time, so no row can keep another out of a run.
 */
async function owedRows(kind: string) {
  const pageAfter = (key: string) =>
    prisma.outboundEmailDelivery.findMany({
      where: {
        kind,
        status: "FAILED",
        resolvedAt: null,
        idempotencyKey: { gt: key },
      },
      orderBy: { idempotencyKey: "asc" },
      take: PAGE,
      select: {
        idempotencyKey: true,
        kind: true,
        recipient: true,
        payloadHash: true,
        attemptCount: true,
        lastError: true,
        createdAt: true,
        updatedAt: true,
      },
    });
  let page = await pageAfter("");
  const rows = [...page];
  while (page.length === PAGE) {
    page = await pageAfter(page[page.length - 1].idempotencyKey);
    rows.push(...page);
  }
  return rows.sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime());
}
type OwedRow = Awaited<ReturnType<typeof owedRows>>[number];

/** For `send` to return when another run sent it first: there is nothing left to do. */
export const ALREADY_SENT = "it was sent already";

/**
 * Sends the emails that are proven not to have gone out: refused, not
 * configured, or never started. A sent or possibly-sent email is not FAILED, so
 * it is never picked up, and a row a person has reconciled (resolvedAt) is left
 * to them. Returns how many sends were tried. One row's fault is reported and
 * does not stop the others, in this run or a later one: its turn is written
 * before anything can fail or hang, which puts it behind the rows still waiting.
 *
 * `send` returns null when it tried, or why the email is no longer owed.
 */
export async function resendOwedEmails(
  {
    kind,
    what,
    contextOf,
  }: {
    kind: string;
    what: string;
    /** What a report about one row says of it. */
    contextOf: (row: OwedRow) => { stage: string; [key: string]: unknown };
  },
  send: (row: OwedRow) => Promise<string | null>,
): Promise<number> {
  let tried = 0;
  for (const row of await owedRows(kind)) {
    const context = contextOf(row);
    try {
      if (Date.now() - row.createdAt.getTime() > GIVE_UP_MS) {
        await closeUnsent(row.idempotencyKey, what, "three days without a send", context);
        continue;
      }
      const wait =
        row.lastError === TURN_TAKEN
          ? FIRST_WAIT_MS
          : Math.max(FIRST_WAIT_MS, row.attemptCount * WAIT_PER_ATTEMPT_MS);
      if (Date.now() - row.updatedAt.getTime() < wait) continue;
      const turn = await prisma.outboundEmailDelivery.updateMany({
        // As it was listed: another run may have taken this turn since.
        where: {
          idempotencyKey: row.idempotencyKey,
          status: "FAILED",
          resolvedAt: null,
          updatedAt: row.updatedAt,
        },
        data: { lastError: TURN_TAKEN, updatedAt: new Date() },
      });
      if (turn.count !== 1) continue;

      const notOwed = await send(row);
      if (notOwed) await closeUnsent(row.idempotencyKey, what, notOwed, context);
      else tried++;
    } catch (error) {
      // Refused, or perhaps sent: it was tried all the same.
      if (
        error instanceof EmailDeliveryRejected ||
        (error instanceof EmailDeliveryPending && error.state === "AMBIGUOUS")
      ) {
        tried++;
      }
      reportError(error, context);
    }
  }
  return tried;
}

/** Takes a row out of the retry job for good, and says so. */
async function closeUnsent(
  idempotencyKey: string,
  what: string,
  reason: string,
  context: { stage: string; [key: string]: unknown },
): Promise<void> {
  const closed = await prisma.outboundEmailDelivery.updateMany({
    where: { idempotencyKey, status: "FAILED", resolvedAt: null },
    data: {
      resolvedAt: new Date(),
      resolvedBy: "cron:retry-failed-webhooks",
      resolutionEvidence: `not re-sent: ${reason}`,
    },
  });
  if (closed.count !== 1) return;
  reportError(new Error(`${what} will not be re-sent: ${reason}`), context);
}
