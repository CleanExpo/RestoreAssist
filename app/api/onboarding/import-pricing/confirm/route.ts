/**
 * POST /api/onboarding/import-pricing/confirm
 *
 * Agentic onboarding phase 1: saves the price list the owner reviewed in the
 * import table. This is the only writer for the import flow; the preview route
 * saves nothing.
 *
 * Body:
 *   libraryName   string   name for the price list (e.g. "Acme Strata 2027 rates")
 *   fileName      string   the uploaded file's name, kept on the description
 *   rows          ReviewedRow[]  the edited table (lib/onboarding-import/confirm.ts)
 *   requirements  ProposedRequirement[]  contract obligations, kept for reference
 *   clientId?     string   link this price list to an existing client (reach-checked)
 *   clientKind?   PRIVATE | COMMERCIAL | INSURER | OTHER  set on that client
 *   xero?         { confirm: true, mappings: { category, accountCode, taxType? }[] }
 *                 written ONLY when confirm is exactly true
 *
 * Everything (price list, lines, client link, Xero codes) is written in one
 * transaction, so a failure leaves nothing half-saved.
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import { resolveClientReach } from "@/lib/auth/assert-tenancy";
import { getWorkspaceForUser } from "@/lib/workspace/provider-connections";
import {
  OrganizationLocaleRequiredError,
  resolveUserGstTreatment,
} from "@/lib/gst/resolve-user-gst";
import { selectOAuthIntegration } from "@/lib/services/integrations/select-oauth";
import {
  clearAccountCodeCache,
  isValidXeroAccountCode,
} from "@/lib/integrations/xero/account-code-resolver";
import {
  buildCostItemDrafts,
  parseRequirements,
  parseReviewedRows,
} from "@/lib/onboarding-import/confirm";
import { IMPORT_LIMITS } from "@/lib/onboarding-import/proposal";
import { CLIENT_KINDS, type ClientKindValue } from "@/lib/onboarding-import/types";

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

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

  return withIdempotency(request, userId, async (rawBody) => {
    try {
      let body: Record<string, unknown> = {};
      try {
        const parsed = rawBody ? JSON.parse(rawBody) : {};
        body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      } catch {
        return apiError(request, { code: "VALIDATION", message: "Invalid JSON body", status: 400 });
      }

      // Nothing sent here is cut or ignored: what can't be kept whole is refused (RA-9215).
      const refuse = (message: string) => apiError(request, { code: "VALIDATION", message, status: 400 });
      const libraryName = text(body.libraryName);
      if (!libraryName) return refuse("Name the price list");
      if (libraryName.length > IMPORT_LIMITS.libraryName) {
        return refuse(`Shorten the price list name to ${IMPORT_LIMITS.libraryName} characters`);
      }
      if (Array.isArray(body.rows) && body.rows.length > IMPORT_LIMITS.rows) {
        return refuse(`A price list holds ${IMPORT_LIMITS.rows.toLocaleString("en-AU")} lines. Save the rest as a second list.`);
      }
      const requirements = parseRequirements(body.requirements);
      if (!requirements) return refuse("The contract terms couldn't be kept whole. Upload the file again.");
      const rows = parseReviewedRows(body.rows);
      if (!rows) {
        return apiError(request, { code: "VALIDATION", message: "No rows to save", status: 400 });
      }

      let treatment;
      try {
        treatment = await resolveUserGstTreatment(userId);
      } catch (err) {
        if (err instanceof OrganizationLocaleRequiredError) {
          return apiError(request, {
            code: "PRECONDITION_FAILED",
            message: "Set your business country (Australia or New Zealand) first, so GST is worked out correctly.",
            status: 409,
          });
        }
        throw err;
      }

      const { drafts, errors } = buildCostItemDrafts(rows, treatment);
      if (errors.length > 0) {
        return NextResponse.json(
          { error: { code: "VALIDATION", message: "Some rows need a decision before saving", rows: errors } },
          { status: 422 },
        );
      }
      if (drafts.length === 0) {
        return apiError(request, { code: "VALIDATION", message: "Every row is unticked", status: 400 });
      }

      // Client link: the client must be one this caller can reach (same rule as
      // the client screens). Checked before any write.
      const clientId = text(body.clientId) || null;
      const clientKind = CLIENT_KINDS.includes(body.clientKind as ClientKindValue)
        ? (body.clientKind as ClientKindValue)
        : null;
      if (body.clientKind && !(clientId && clientKind)) {
        return refuse("Add the client ID to set a client type, or choose \"Don't change\"");
      }
      if (clientId) {
        const reach = await resolveClientReach(session);
        if (!reach.ok) {
          return apiError(request, { code: "FORBIDDEN", message: reach.reason, status: reach.status });
        }
        const client = await prisma.client.findFirst({
          where: { AND: [{ id: clientId }, reach.data] },
          select: { id: true },
        });
        if (!client) {
          return apiError(request, { code: "NOT_FOUND", message: "Client not found", status: 404 });
        }
      }

      // Xero codes are written only when the owner ticked "Set these Xero codes".
      const xeroInput = (body.xero && typeof body.xero === "object" ? body.xero : {}) as Record<string, unknown>;
      const writeXero = xeroInput.confirm === true;
      let xeroIntegrationId: string | null = null;
      const xeroMappings: { category: string; accountCode: string; taxType: string }[] = [];
      if (writeXero) {
        const xero = await selectOAuthIntegration({ prisma, userId, provider: "XERO", requireReady: true });
        if (!xero.ok) {
          return apiError(request, { code: "PRECONDITION_FAILED", message: "Connect Xero first", status: 409 });
        }
        xeroIntegrationId = xero.data.id;
        const mappings = Array.isArray(xeroInput.mappings) ? xeroInput.mappings : [];
        if (mappings.length > IMPORT_LIMITS.xeroCategories) {
          return refuse(`Set up to ${IMPORT_LIMITS.xeroCategories} Xero codes at a time`);
        }
        for (const m of mappings) {
          const rec = (m && typeof m === "object" ? m : {}) as Record<string, unknown>;
          const category = text(rec.category);
          const accountCode = text(rec.accountCode);
          if (!category || !isValidXeroAccountCode(accountCode)) {
            return apiError(request, {
              code: "VALIDATION",
              message: `Xero account code for "${category || "?"}" isn't valid`,
              status: 400,
            });
          }
          xeroMappings.push({ category, accountCode, taxType: text(rec.taxType) || treatment.xeroTaxType });
        }
      }

      const workspace = await getWorkspaceForUser(userId);
      const existing = await prisma.costLibrary.findFirst({
        where: { userId, name: libraryName },
        select: { id: true },
      });
      if (existing) {
        return apiError(request, {
          code: "CONFLICT",
          message: "You already have a price list with that name. Choose another name.",
          status: 409,
        });
      }

      const fileName = text(body.fileName);

      const library = await prisma.$transaction(async (tx) => {
        const lib = await tx.costLibrary.create({
          data: {
            name: libraryName,
            region: treatment.country,
            description: fileName ? `Imported from ${fileName}` : "Imported price list",
            userId,
            workspaceId: workspace?.id ?? null,
            contractRequirements: requirements.length ? (requirements as unknown as object[]) : undefined,
          },
          select: { id: true, name: true },
        });
        await tx.costItem.createMany({
          data: drafts.map((d) => ({ ...d, libraryId: lib.id })),
        });
        if (clientId) {
          await tx.client.update({
            where: { id: clientId },
            data: { costLibraryId: lib.id, ...(clientKind ? { clientKind } : {}) },
          });
        }
        if (xeroIntegrationId) {
          for (const m of xeroMappings) {
            await tx.xeroAccountCodeMapping.upsert({
              where: { integrationId_category: { integrationId: xeroIntegrationId, category: m.category } },
              create: { integrationId: xeroIntegrationId, ...m },
              update: { accountCode: m.accountCode, taxType: m.taxType },
            });
          }
        }
        return lib;
      });
      if (xeroIntegrationId) clearAccountCodeCache(xeroIntegrationId);

      return NextResponse.json(
        {
          data: {
            library,
            savedLines: drafts.length,
            linkedClientId: clientId,
            xeroCodesSaved: xeroIntegrationId ? xeroMappings.length : 0,
          },
        },
        { status: 201 },
      );
    } catch (error) {
      return fromException(request, error, { stage: "onboarding.import-pricing.confirm" });
    }
  });
}
