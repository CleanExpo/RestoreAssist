/**
 * POST /api/onboarding/import-pricing/preview
 *
 * Agentic onboarding phase 1: reads an uploaded schedule of rates (CSV, XLSX or
 * PDF contract) into a PROPOSED price list. Writes nothing: the owner reviews
 * and edits the table, then calls the confirm route.
 *
 * Owner/manager only (prices). PDFs are read with the business's own AI key
 * (lib/ai/workspace-byok-dispatch.ts), so the cost sits with the business; the
 * AI sees only the uploaded document. If Xero is connected, the current account
 * code for each category is proposed alongside, for review.
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import { hasActiveSubscription } from "@/lib/billing/subscription-gate";
import { getWorkspaceForUser } from "@/lib/workspace/provider-connections";
import {
  resolveWorkspaceRouterConfig,
  workspaceByokDispatch,
} from "@/lib/ai/workspace-byok-dispatch";
import { selectOAuthIntegration } from "@/lib/services/integrations/select-oauth";
import { resolveAccountCode } from "@/lib/integrations/xero/account-code-resolver";
import {
  fileKindOf,
  MAX_IMPORT_BYTES,
  NeedsAiKeyError,
  readUploadedFile,
  UnreadableFileError,
} from "@/lib/onboarding-import/read-file";
import { IMPORT_LIMITS } from "@/lib/onboarding-import/proposal";
import type { AskModel } from "@/lib/onboarding-import/pdf";

// A long contract takes several AI calls, one after another.
export const maxDuration = 300;

export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, { code: "UNAUTHORIZED", message: "Unauthorised", status: 401 });
  }
  const gate = await assertMoneyViewer(session);
  if (!gate.ok) {
    return apiError(request, {
      code: gate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
      message: gate.reason,
      status: gate.status,
    });
  }
  const userId = session.user.id;

  try {
    const form = await request.formData().catch(() => null);
    const file = form?.get("file");
    if (!file || typeof file === "string") {
      return apiError(request, { code: "VALIDATION", message: "Attach a CSV, XLSX or PDF file", status: 400 });
    }
    if (file.size > MAX_IMPORT_BYTES) {
      return apiError(request, { code: "PAYLOAD_TOO_LARGE", message: "The file is larger than 10 MB", status: 413 });
    }
    const kind = fileKindOf(file.name, file.type);
    if (!kind) {
      return apiError(request, { code: "VALIDATION", message: "Use a CSV, XLSX or PDF file", status: 415 });
    }
    const buffer = Buffer.from(await file.arrayBuffer());

    let ask: AskModel | null = null;
    if (kind === "pdf") {
      if (!(await hasActiveSubscription(userId))) {
        return apiError(request, {
          code: "PAYMENT_REQUIRED",
          message: "Reading a PDF needs a current subscription. You can still upload a spreadsheet.",
          status: 402,
        });
      }
      const workspace = await getWorkspaceForUser(userId);
      const config = workspace ? await resolveWorkspaceRouterConfig(workspace.id) : null;
      if (workspace && config) {
        ask = async (systemPrompt, userPrompt) =>
          (
            await workspaceByokDispatch({
              workspaceId: workspace.id,
              memberId: userId,
              model: config.byokModel,
              systemPrompt,
              userPrompt,
              temperature: 0,
              maxTokens: 8_000,
              taskType: "workflow_automation",
            })
          ).text;
      }
    }

    let proposal;
    try {
      proposal = await readUploadedFile(buffer, file.name, kind, ask);
    } catch (err) {
      if (err instanceof NeedsAiKeyError) {
        return apiError(request, { code: "PAYMENT_REQUIRED", message: err.message, status: 402 });
      }
      if (err instanceof UnreadableFileError) {
        return apiError(request, { code: "VALIDATION", message: err.message, status: 422, err: err.cause, stage: "onboarding.import-pricing.read-file" });
      }
      throw err;
    }

    // Xero: propose the current code per category for review. Read only.
    const xero = await selectOAuthIntegration({ prisma, userId, provider: "XERO", requireReady: true });
    let xeroSuggestions: { category: string; accountCode: string; taxType: string }[] = [];
    const allCategories = Array.from(new Set(proposal.rows.map((r) => r.category)));
    const categories = allCategories.slice(0, IMPORT_LIMITS.xeroCategories);
    const withoutCode = allCategories.length - categories.length;
    if (xero.ok) {
      xeroSuggestions = await Promise.all(
        categories.map(async (category) => ({
          category,
          ...(await resolveAccountCode({ integrationId: xero.data.id, lineItemCategory: category })),
        })),
      );
    }

    return NextResponse.json({
      data: { proposal, xero: { connected: xero.ok, suggestions: xeroSuggestions, withoutCode } },
    });
  } catch (error) {
    return fromException(request, error, { stage: "onboarding.import-pricing.preview" });
  }
}
