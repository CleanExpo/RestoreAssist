import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { selectOAuthIntegration } from "@/lib/services/integrations/select-oauth";
import type { Integration, InvoiceStatus } from "@prisma/client";
import { externalTotalProblem } from "@/lib/integrations/external-total";
import { isDraft } from "@/lib/invoice-status";
import { inBusinessDays } from "@/lib/invoices/billing-day";
import { syncInvoiceToXero } from "@/lib/integrations/xero";
import { syncInvoiceToQuickBooks } from "@/lib/integrations/quickbooks";
import { syncInvoiceToMYOB } from "@/lib/integrations/myob";
import { withIdempotency } from "@/lib/idempotency";
import {
  getSyncErrorMessage,
  INVOICE_SYNC_FAILURE_MESSAGE,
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

/** The invoice's number in a system it was synced to before another. */
async function numberIn(provider: string, invoiceId: string): Promise<string | null> {
  const syncs = await prisma.invoiceAuditLog.findMany({
    where: { invoiceId, action: { in: ["sync_completed", "sync_failed"] } },
    select: { metadata: true },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  for (const { metadata } of syncs) {
    const sync = metadata as { provider?: unknown; externalInvoiceId?: unknown } | null;
    if (
      String(sync?.provider).toUpperCase() === provider &&
      typeof sync?.externalInvoiceId === "string" &&
      sync.externalInvoiceId
    ) return sync.externalInvoiceId;
  }
  return null;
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

      // One sync of an invoice at a time, to whichever system: two at once
      // would each make an invoice there. The system it was last in stays on
      // it, with its number there, until this one has it too.
      const mine = await ownRecords(userId);
      const claimed = await prisma.invoice.updateMany({
        where: {
          id,
          ...mine,
          status: { notIn: ["DRAFT", ...NO_LONGER_OWED] },
          OR: [
            { externalSyncStatus: null },
            { externalSyncStatus: { not: "PENDING" } },
            { updatedAt: { lt: new Date(Date.now() - SYNCING_MS) } },
          ],
        },
        data: { externalSyncStatus: "PENDING", externalSyncError: null },
      });
      if (claimed.count === 0) {
        const response = apiError(request, {
          code: "CONFLICT",
          message: "This invoice is being synced right now, so nothing was sent. Check it in a few minutes.",
          status: 409,
        });
        response.headers.set("X-RestoreAssist-Idempotency-No-Cache", "true");
        return response;
      }

      // Create audit log
      await prisma.invoiceAuditLog.create({
        data: {
          invoiceId: id,
          userId: userId,
          action: "sync_initiated",
          description: `Started sync to ${provider}`,
          metadata: {
            provider,
          },
        },
      });

      // Sync to accounting software based on provider
      let externalInvoiceId = "";
      let syncResult: any;
      const gstTreatment = getGstTreatmentForCurrency(invoice.currency);

      try {
        // A business that changed systems and came back has it in both.
        const there =
          !invoice.externalSyncProvider || invoice.externalSyncProvider.toUpperCase() === PROVIDER
            ? invoice.externalInvoiceId
            : await numberIn(PROVIDER, id);
        // The days the invoice says, not the ones an older one's time falls on in
        // the accounting system's own zone.
        const [dated] = await inBusinessDays(userId, [invoice]);
        const toSend = {
          ...dated,
          externalInvoiceId: there,
          externalSyncProvider: PROVIDER,
          mayBeThere: !there && invoice.externalSyncStatus != null,
        };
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
        const wrongTotal = externalTotalProblem(invoice, syncResult);
        if (wrongTotal) {
          // It is there, so keep which one it is: the next try corrects it
          // rather than making another.
          await prisma.invoice.update({
            where: { id, ...mine },
            data: {
              externalInvoiceId,
              externalSyncProvider: PROVIDER,
              externalSyncStatus: "FAILED",
              externalSyncError: wrongTotal,
            },
          });
          await prisma.invoiceAuditLog.create({
            data: {
              invoiceId: id,
              userId,
              action: "sync_failed",
              description: `The total in ${provider} is different`,
              metadata: { provider, externalInvoiceId, total: syncResult.total },
            },
          });
          return apiError(request, {
            code: "UPSTREAM_FAILED",
            message: wrongTotal,
            status: 502,
            stage: "sync-total",
          });
        }

        // Update invoice with external reference and success status
        await prisma.invoice.update({
          where: { id, ...mine },
          data: {
            externalInvoiceId,
            externalSyncProvider: PROVIDER,
            externalSyncStatus: "SYNCED",
            externalSyncedAt: new Date(),
            externalSyncError: null,
          },
        });

        // Update integration last sync time
        await prisma.integration.update({
          where: { id: integration.id },
          data: {
            lastSyncAt: new Date(),
            syncError: null,
          },
        });

        // Create success audit log
        await prisma.invoiceAuditLog.create({
          data: {
            invoiceId: id,
            userId: userId,
            action: "sync_completed",
            description: `Successfully synced to ${provider}`,
            metadata: {
              provider,
              externalInvoiceId,
              ...syncResult,
            },
          },
        });

        // Create integration sync log
        await prisma.integrationSyncLog.create({
          data: {
            integrationId: integration.id,
            syncType: "INVOICE",
            status: "SUCCESS",
            recordsProcessed: 1,
            recordsFailed: 0,
            completedAt: new Date(),
          },
        });

        // Only the invoice goes across, so there it is still owed in full.
        const settled = invoice.totalIncGST - invoice.amountDue;
        return NextResponse.json({
          success: true,
          message: `Invoice synced successfully to ${provider}`,
          ...(settled > 0 && {
            warning: `The invoice is in ${provider}, but the $${(settled / 100).toFixed(2)} already paid or credited here is not. Record it there too, or it will show as still owing.`,
          }),
          externalInvoiceId,
          syncResult,
        });
      } catch (syncError: unknown) {
        const syncErrorMessage = getSyncErrorMessage(syncError);
        console.error(`Error syncing to ${provider}:`, syncError);

        // Update invoice with error status
        await prisma.invoice.update({
          where: { id, ...mine },
          data: {
            externalSyncStatus: "FAILED",
            externalSyncError: INVOICE_SYNC_FAILURE_MESSAGE,
          },
        });

        // Update integration with error
        await prisma.integration.update({
          where: { id: integration.id },
          data: {
            syncError: INVOICE_SYNC_FAILURE_MESSAGE,
          },
        });

        // Create error audit log
        await prisma.invoiceAuditLog.create({
          data: {
            invoiceId: id,
            userId: userId,
            action: "sync_failed",
            description: `Failed to sync to ${provider}`,
            metadata: {
              provider,
              error: syncErrorMessage,
            },
          },
        });

        // Create integration sync log
        await prisma.integrationSyncLog.create({
          data: {
            integrationId: integration.id,
            syncType: "INVOICE",
            status: "FAILED",
            recordsProcessed: 0,
            recordsFailed: 1,
            errorMessage: INVOICE_SYNC_FAILURE_MESSAGE,
            completedAt: new Date(),
          },
        });

        return apiError(request, {
          code: "UPSTREAM_FAILED",
          message: INVOICE_SYNC_FAILURE_MESSAGE,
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
