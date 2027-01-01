import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { selectOAuthIntegration } from "@/lib/services/integrations/select-oauth";
import type { Integration, InvoiceStatus } from "@prisma/client";
import { externalCents, externalTotalProblem } from "@/lib/integrations/external-total";
import { isDraft } from "@/lib/invoice-status";
import { syncInvoiceToXero } from "@/lib/integrations/xero";
import { syncInvoiceToQuickBooks } from "@/lib/integrations/quickbooks";
import { syncInvoiceToMYOB } from "@/lib/integrations/myob";
import { neverReplayed, withIdempotency } from "@/lib/idempotency";
import { SENDING_MS } from "@/lib/invoices/sending";
import { idThere, noteStoppedTry, triedSince } from "@/lib/invoices/sync-history";
import {
  getSyncErrorMessage,
  INVOICE_SYNC_FAILURE_MESSAGE,
  SyncNotSavedError,
  SyncRefusedError,
  SyncUnknownError,
} from "@/lib/integrations/sync-error";
import { apiError, fromException } from "@/lib/api-errors";
import { getGstTreatmentForCurrency } from "@/lib/gst-rules";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import {
  createSubscriptionRequiredResponse,
  decideIntegrationWork,
} from "@/lib/integrations/subscription-guard";

/** Settled without the customer paying it: there is nothing left to collect. */
const NO_LONGER_OWED: InvoiceStatus[] = ["CANCELLED", "WRITTEN_OFF", "REFUNDED"];

/** Longer than a sync takes: until then a claim may still be at work. */
const SYNCING_MS = 5 * 60_000;

const SYSTEM_NAMES: Record<string, string> = {
  xero: "Xero",
  quickbooks: "QuickBooks",
  myob: "MYOB",
};

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/**
 * What differs between what is owing here and there, or null. What was paid
 * here isn't sent, and a payment added there can come back as one more here.
 */
function balanceWarning(
  system: string,
  here: { amountDue: number },
  balance: unknown,
): string | null {
  const there = externalCents(balance);
  if (there === here.amountDue) return null;
  if (there === null) {
    return `The invoice is in ${system}, but what is owing there couldn't be read. Here it is ${dollars(here.amountDue)}. Payments aren't sent with an invoice, so check it there.`;
  }
  return `The invoice is in ${system}, where ${dollars(there)} is still owing. Here it is ${dollars(here.amountDue)}. Payments aren't sent with an invoice. If you add one there that is already here, give it the same reference so that it isn't taken for another.`;
}

/** History that must not turn a finished sync into a failed one. */
async function note(what: string, write: () => Promise<unknown>) {
  try {
    await write();
  } catch (error: unknown) {
    console.error(`Invoice sync: ${what} was not saved:`, error);
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }
  // RA-8494: prices only for a caller who may see money (never a technician).
  const priceGate = await assertMoneyViewer(session);
  if (!priceGate.ok) {
    return apiError(request, {
      code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
      message: priceGate.reason,
      status: priceGate.status,
    });
  }
  const userId = session.user.id;
  const { id } = await params;

  // RA-1266: syncing to Xero/QuickBooks/MYOB is an external API call that
  // creates invoice records downstream. Retry without idempotency creates
  // duplicate invoices in the accounting system.
  return withIdempotency(request, userId, async (rawBody) => {
    try {
      let body: any;
      try {
        body = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid JSON body",
          status: 400,
        });
      }
      const provider = body?.provider;
      const normalizedProvider =
        typeof provider === "string" ? provider.toLowerCase() : "";
      const PROVIDER = normalizedProvider.toUpperCase();

      if (!normalizedProvider) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Provider is required (xero, quickbooks, or myob)",
          status: 400,
        });
      }

      if (!["xero", "quickbooks", "myob"].includes(normalizedProvider)) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Unsupported provider",
          status: 400,
        });
      }

      // Fetch invoice with all related data
      const invoice = await prisma.invoice.findUnique({
        where: {
          id,
          ...(await ownRecords(userId)),
        },
        include: {
          lineItems: {
            orderBy: { sortOrder: "asc" },
            select: {
              id: true,
              description: true,
              category: true,
              quantity: true,
              unitPrice: true,
              xeroAccountCode: true,
              subtotal: true,
              gstRate: true,
              gstAmount: true,
              total: true,
              sortOrder: true,
            },
          },
        },
      });

      if (!invoice) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Invoice not found",
          status: 404,
        });
      }

      // Can't sync draft invoices
      if (isDraft(invoice.status)) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Cannot sync draft invoices. Please send the invoice first.",
          status: 400,
        });
      }

      // One that no longer stands would be owed there in full.
      if (NO_LONGER_OWED.includes(invoice.status)) {
        return apiError(request, {
          code: "VALIDATION",
          message: `This invoice is ${invoice.status.replace(/_/g, " ").toLowerCase()}, so it was not sent. If it is already in ${provider}, change it there.`,
          status: 400,
        });
      }

      // Check if integration is connected
      const selection = await selectOAuthIntegration({
        prisma, userId, provider: PROVIDER as never,
        workspaceId: invoice.workspaceId ?? null, requireReady: true,
      });
      // RA-8446: readiness is selectOAuthIntegration({ requireReady })'s answer.
      // A lapsed access token is not a refusal: the provider sync refreshes it.
      if (!selection.ok && selection.reason === "NOT_READY") {
        return apiError(request, {
          code: "VALIDATION",
          message: `${provider} integration is not connected. Please reconnect.`,
          status: 400,
        });
      }
      const integration = selection.ok ? selection.data : null;

      if (!integration) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: `No ${provider} integration found. Please connect to ${provider} first.`,
          status: 404,
        });
      }

      // Before anything is claimed: another currency can't be sent at all.
      if (invoice.currency !== "AUD" && invoice.currency !== "NZD") {
        return apiError(request, {
          code: "VALIDATION",
          message: "Only invoices in Australian or New Zealand dollars can be sent.",
          status: 400,
        });
      }
      const gstTreatment = getGstTreatmentForCurrency(invoice.currency);

      // D-030: decided on the selected row, the one the push below uses. A
      // business with paid history syncs as before; a business that never
      // paid is refused once its trial or Founding Trial access ends (a
      // Founding Trial covers only its bound workspace).
      const work = await decideIntegrationWork(integration);
      if (!work.allowed) {
        return NextResponse.json(createSubscriptionRequiredResponse(work.access), {
          status: 403,
        });
      }

      const company = (PROVIDER === "QUICKBOOKS" ? integration.realmId : integration.tenantId) ?? null;
      const system = SYSTEM_NAMES[normalizedProvider];

      // One sync of an invoice at a time, to whichever system: two at once
      // would each make an invoice there. The system it was last in stays on
      // it, with its number there, until this one has it too. Each claim takes
      // the next number, so one read before another sync finished can't claim,
      // and one that was given up for dead can't write over the next.
      const mine = await ownRecords(userId);
      const attempt = (invoice.externalSyncRetryCount ?? 0) + 1;
      const startedAt = new Date();
      const claimed = await prisma.invoice.updateMany({
        where: {
          id,
          ...mine,
          status: { notIn: ["DRAFT", ...NO_LONGER_OWED] },
          externalSyncRetryCount: attempt - 1,
          OR: [
            { externalSyncStatus: null },
            { externalSyncStatus: { not: "PENDING" } },
            { updatedAt: { lt: new Date(Date.now() - SYNCING_MS) } },
          ],
          // While its email is going, a refusal still puts it back to draft.
          emails: {
            none: {
              emailType: "SENT",
              resendEmailId: null,
              sentAt: { gt: new Date(Date.now() - SENDING_MS) },
            },
          },
        },
        data: {
          externalSyncStatus: "PENDING",
          externalSyncError: null,
          externalSyncRetryCount: attempt,
        },
      });
      if (claimed.count === 0) {
        return neverReplayed(
          apiError(request, {
            code: "CONFLICT",
            message: "This invoice is being emailed or synced right now, so nothing was sent. Check it in a few minutes.",
            status: 409,
          }),
        );
      }
      // How it went is saved only while this is still the sync that runs.
      const thisSync = {
        id,
        ...mine,
        externalSyncStatus: "PENDING" as const,
        externalSyncRetryCount: attempt,
      };

      // In another system already, and still there whatever happens here.
      const elsewhere =
        invoice.externalInvoiceId &&
        invoice.externalSyncProvider &&
        invoice.externalSyncProvider.toUpperCase() !== PROVIDER
          ? (SYSTEM_NAMES[invoice.externalSyncProvider.toLowerCase()] ?? invoice.externalSyncProvider)
          : null;

      // Sync to accounting software based on provider
      let externalInvoiceId = "";
      let syncResult: any;

      try {
        if (invoice.externalSyncStatus === "PENDING") await noteStoppedTry(id, userId);
        const there = await idThere(PROVIDER, company, invoice);
        const since = there ? null : await triedSince(PROVIDER, company, id);
        const toSend = {
          ...invoice,
          externalInvoiceId: there,
          externalSyncProvider: PROVIDER,
          triedSince: since,
          mayBeThere: since !== null,
        };
        await prisma.invoiceAuditLog.create({
          data: {
            invoiceId: id,
            userId: userId,
            action: "sync_initiated",
            description: `Started sync to ${provider}`,
            metadata: { provider: normalizedProvider, company },
          },
        });
        switch (normalizedProvider) {
          case "xero":
            syncResult = await syncInvoiceToXero(
              toSend,
              integration as Integration,
              gstTreatment.country,
            );
            externalInvoiceId = syncResult.invoiceId;
            break;

          case "quickbooks":
            syncResult = await syncInvoiceToQuickBooks(
              toSend,
              integration as Integration,
              gstTreatment.country,
            );
            externalInvoiceId = syncResult.invoiceId;
            break;

          case "myob":
            syncResult = await syncInvoiceToMYOB(
              toSend,
              integration as Integration,
              gstTreatment.country,
            );
            externalInvoiceId = syncResult.invoiceId;
            break;
        }

        if (!externalInvoiceId) {
          throw new Error("Provider did not return an invoice ID");
        }
        // Xero is asked for the currency, so an answer without one is not agreement.
        const answered = PROVIDER === "XERO" ? { currency: undefined, ...syncResult } : syncResult;
        const wrongTotal = externalTotalProblem(invoice, answered);
        if (wrongTotal) {
          // It is there, so keep which one it is: the next try corrects it
          // rather than making another. A good copy in another system stays
          // the one it is linked to, and the history keeps this one.
          await (async () => {
            await prisma.invoiceAuditLog.create({
              data: {
                invoiceId: id,
                userId,
                action: "sync_failed",
                description: `The total in ${system} is different`,
                metadata: {
                  provider: normalizedProvider,
                  company,
                  externalInvoiceId,
                  invoiceNumber: syncResult.invoiceNumber ?? null,
                  total: syncResult.total,
                },
              },
            });
            await prisma.invoice.updateMany({
              where: thisSync,
              data: {
                ...(elsewhere ? {} : { externalInvoiceId, externalSyncProvider: PROVIDER }),
                externalSyncStatus: "FAILED",
                externalSyncError: elsewhere
                  ? `${system}: ${wrongTotal} It is still in ${elsewhere}.`
                  : wrongTotal,
              },
            });
          })().catch((cause: unknown) => {
            throw new SyncNotSavedError(system, { cause });
          });
          return apiError(request, {
            code: "UPSTREAM_FAILED",
            message: wrongTotal,
            status: 502,
            stage: "sync-total",
          });
        }

        // With its history, in one save: once it is linked elsewhere, that
        // entry is how money for this copy still finds the invoice. Kept for
        // one that lost its claim too, because this is the invoice it made.
        const saved = await prisma.$transaction(async (tx) => {
          const linked = await tx.invoice.updateMany({
            where: thisSync,
            data: {
              externalInvoiceId,
              externalSyncProvider: PROVIDER,
              externalSyncStatus: "SYNCED",
              externalSyncedAt: new Date(),
              externalSyncError: null,
            },
          });
          await tx.invoiceAuditLog.create({
            data: {
              invoiceId: id,
              userId: userId,
              action: "sync_completed",
              description: `Successfully synced to ${provider}`,
              metadata: {
                ...syncResult,
                provider: normalizedProvider,
                company,
                externalInvoiceId,
              },
            },
          });
          return linked;
        }).catch((cause: unknown) => {
          throw new SyncNotSavedError(system, { cause });
        });
        if (saved.count === 0) {
          return neverReplayed(
            apiError(request, {
              code: "CONFLICT",
              message: `This took so long that another sync was started. Check the invoice in ${system}.`,
              status: 409,
            }),
          );
        }

        await note("the connection's last sync", () =>
          // Not lastSyncAt: the hourly run sends what changed since then, and
          // this was one invoice. Only while it is for the same company.
          prisma.integration.updateMany({
            where: { id: integration.id, tenantId: integration.tenantId, realmId: integration.realmId },
            data: { syncError: null },
          }),
        );
        await note("the connection's history", () =>
          prisma.integrationSyncLog.create({
            data: {
              integrationId: integration.id,
              syncType: "INVOICE",
              status: "SUCCESS",
              recordsProcessed: 1,
              recordsFailed: 0,
              completedAt: new Date(),
            },
          }),
        );

        // As it is now: a payment can have been recorded while this ran.
        const now = await prisma.invoice
          .findUnique({ where: { id, ...mine }, select: { amountDue: true } })
          .catch(() => undefined);
        const warning =
          now === undefined
            ? `The invoice is in ${system}, but what is owing there couldn't be compared with here. Check it there.`
            : now && balanceWarning(system, now, syncResult.balance);
        // Sending it again corrects the same one, so no copy of this answer is
        // kept for someone who may no longer open the invoice.
        return neverReplayed(NextResponse.json({
          success: true,
          message: `Invoice synced successfully to ${provider}`,
          ...(warning && { warning }),
          externalInvoiceId,
          syncResult,
        }));
      } catch (syncError: unknown) {
        const syncErrorMessage = getSyncErrorMessage(syncError);
        console.error(`Error syncing to ${provider}:`, syncError);

        const refused = syncError instanceof SyncRefusedError;
        const unknown = syncError instanceof SyncUnknownError;
        const shown = refused || unknown ? syncError.message : INVOICE_SYNC_FAILURE_MESSAGE;
        await prisma.invoice.updateMany({
          where: thisSync,
          data: {
            externalSyncStatus: "FAILED",
            externalSyncError: elsewhere
              ? `${unknown ? "" : `It was not sent to ${system}: `}${shown} It is still in ${elsewhere}.`
              : shown,
          },
        });

        // One invoice refused, or not saved here, says nothing about the connection.
        if (!refused && !(syncError instanceof SyncNotSavedError)) {
          await note("the connection's error", () =>
            prisma.integration.updateMany({
              where: { id: integration.id, tenantId: integration.tenantId, realmId: integration.realmId },
              data: { syncError: INVOICE_SYNC_FAILURE_MESSAGE },
            }),
          );
        }
        await note("the invoice's history", () =>
          prisma.invoiceAuditLog.create({
            data: {
              invoiceId: id,
              userId: userId,
              action: "sync_failed",
              description: `Failed to sync to ${provider}`,
              metadata: {
                provider: normalizedProvider,
                company,
                error: syncErrorMessage,
                ...(unknown && { unknownSince: startedAt.toISOString() }),
              },
            },
          }),
        );
        await note("the connection's history", () =>
          prisma.integrationSyncLog.create({
            data: {
              integrationId: integration.id,
              syncType: "INVOICE",
              status: "FAILED",
              recordsProcessed: 0,
              recordsFailed: 1,
              errorMessage: shown,
              completedAt: new Date(),
            },
          }),
        );

        if (refused) {
          return neverReplayed(
            apiError(request, { code: "CONFLICT", message: shown, status: 409 }),
          );
        }
        return apiError(request, {
          code: "UPSTREAM_FAILED",
          message: shown,
          status: 500,
          err: syncError,
          stage: "sync-provider",
        });
      }
    } catch (error: any) {
      console.error("Error in invoice sync:", error);
      return fromException(request, error, { stage: "sync" });
    }
  });
}

// GET - Check sync status
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }
    // RA-8494: prices only for a caller who may see money (never a technician).
    const priceGate = await assertMoneyViewer(session);
    if (!priceGate.ok) {
      return apiError(request, {
        code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: priceGate.reason,
        status: priceGate.status,
      });
    }

    const { id } = await params;

    const invoice = await prisma.invoice.findUnique({
      where: {
        id,
        ...(await ownRecords(session.user.id)),
      },
      select: {
        externalInvoiceId: true,
        externalSyncProvider: true,
        externalSyncStatus: true,
        externalSyncedAt: true,
        externalSyncError: true,
      },
    });

    if (!invoice) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Invoice not found",
        status: 404,
      });
    }

    return NextResponse.json({
      externalInvoiceId: invoice.externalInvoiceId,
      provider: invoice.externalSyncProvider,
      status: invoice.externalSyncStatus,
      syncedAt: invoice.externalSyncedAt,
      error: invoice.externalSyncError,
    });
  } catch (error: any) {
    console.error("Error getting sync status:", error);
    return fromException(request, error, { stage: "sync-status" });
  }
}
