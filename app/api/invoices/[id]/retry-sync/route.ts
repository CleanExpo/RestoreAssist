import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { selectOAuthIntegration } from "@/lib/services/integrations/select-oauth";
import { queueInvoiceSync } from "@/lib/integrations/sync-queue";
import { IntegrationProvider } from "@prisma/client";
import { withIdempotency } from "@/lib/idempotency";
import { apiError } from "@/lib/api-errors";
import { assertMoneyViewer } from "@/lib/auth/redact-money";

/**
 * POST /api/invoices/[id]/retry-sync - Manually retry failed invoice sync
 *
 * Allows users to manually retry failed sync operations
 */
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

  // RA-1266: retry-sync queues a sync job — double-click would queue
  // the same job twice and duplicate the downstream invoice write.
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

      if (!provider) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Provider is required",
          status: 400,
        });
      }

      const validProviders: IntegrationProvider[] = [
        "XERO",
        "QUICKBOOKS",
        "MYOB",
        "SERVICEM8",
        "ASCORA",
      ];

      if (!validProviders.includes(provider as IntegrationProvider)) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid provider",
          status: 400,
        });
      }

      const invoice = await prisma.invoice.findUnique({
        where: { id, ...(await ownRecords(userId)) },
      });

      if (!invoice) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Invoice not found",
          status: 404,
        });
      }

      const selection = await selectOAuthIntegration({
        prisma, userId, provider: provider.toUpperCase(),
        workspaceId: invoice.workspaceId ?? null, requireReady: true,
      });
      const integration = selection.ok ? selection.data : null;

      if (!integration) {
        return apiError(request, {
          code: "VALIDATION",
          message: `${provider} integration not connected`,
          status: 400,
        });
      }

      const jobId = await queueInvoiceSync(
        invoice.id,
        provider as IntegrationProvider,
        "HIGH",
      );

      await prisma.invoiceAuditLog.create({
        data: {
          invoiceId: invoice.id,
          userId,
          action: "sync_retry",
          description: `Manual retry of sync to ${provider}`,
          metadata: { provider, jobId },
        },
      });

      return NextResponse.json({
        success: true,
        jobId,
        message: `Sync to ${provider} queued for retry`,
      });
    } catch (error: any) {
      console.error("[Retry Sync] Error retrying sync:", error);
      return NextResponse.json(
        { success: false, error: "Failed to retry sync" },
        { status: 500 },
      );
    }
  });
}
