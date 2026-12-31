import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { selectOAuthIntegration } from "@/lib/services/integrations/select-oauth";
import type { Integration } from "@prisma/client";
import { externalTotalProblem } from "@/lib/integrations/external-total";
import { isDraft } from "@/lib/invoice-status";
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
      const { provider } = body;
      const normalizedProvider =
        typeof provider === "string" ? provider.toLowerCase() : "";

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

      // Check if integration is connected
      const selection = await selectOAuthIntegration({
        prisma, userId, provider: provider.toUpperCase(),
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

      // Update invoice sync status to PENDING
      await prisma.invoice.update({
        where: { id, ...(await ownRecords(userId)) },
        data: {
          externalSyncStatus: "PENDING",
          externalSyncProvider: provider.toUpperCase(),
          externalSyncError: null,
        },
      });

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
        switch (provider.toLowerCase()) {
          case "xero":
            syncResult = await syncInvoiceToXero(
              invoice,
              integration as Integration,
              gstTreatment.country,
            );
            externalInvoiceId = syncResult.invoiceId;
            break;

          case "quickbooks":
            syncResult = await syncInvoiceToQuickBooks(
              invoice,
              integration as Integration,
              gstTreatment.country,
            );
            externalInvoiceId = syncResult.invoiceId;
            break;

          case "myob":
            syncResult = await syncInvoiceToMYOB(
              invoice,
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
            where: { id, ...(await ownRecords(userId)) },
            data: {
              externalInvoiceId,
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
          where: { id, ...(await ownRecords(userId)) },
          data: {
            externalInvoiceId,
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

        return NextResponse.json({
          success: true,
          message: `Invoice synced successfully to ${provider}`,
          externalInvoiceId,
          syncResult,
        });
      } catch (syncError: unknown) {
        const syncErrorMessage = getSyncErrorMessage(syncError);
        console.error(`Error syncing to ${provider}:`, syncError);

        // Update invoice with error status
        await prisma.invoice.update({
          where: { id, ...(await ownRecords(userId)) },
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
