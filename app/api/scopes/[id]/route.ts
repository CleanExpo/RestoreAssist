import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import type { Prisma, Scope } from "@prisma/client";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import {
  resolvePriceableReport,
  type SessionLike,
} from "@/lib/auth/assert-tenancy";
import { ownRecords, ownsRecord } from "@/lib/auth/own-records";
import { retireAnswersToScope, scopeChanged } from "@/lib/estimate/client-approval";
import { readPricingFreeze } from "@/lib/estimate/pricing-freeze";
import { lockReportForPricing } from "@/lib/estimate/report-pricing-lock";

/**
 * GET / PATCH / DELETE /api/scopes/[id]
 *
 * Single-scope CRUD. Closes RA-1273. Scopes are first-class resources
 * (1:1 with Report, feeding Estimate + line items). UI previously had
 * to round-trip the full parent report payload to edit a scope, which
 * rewrote unrelated fields. These three verbs let the scope editor
 * persist partial changes without touching the report.
 *
 * Ownership model: ownership is enforced through the parent Report's
 * userId, less reports of a business the caller has since left.
 */

type LoadResult =
  | { kind: "ok"; scope: Awaited<ReturnType<typeof prisma.scope.findUnique>> }
  | { kind: "not_found" }
  | { kind: "forbidden" };

async function loadScopeForUser(
  id: string,
  session: SessionLike & { user: { id: string } },
): Promise<LoadResult> {
  const scope = await prisma.scope.findUnique({
    where: { id },
    include: { report: { select: { userId: true, createdAt: true, id: true } } },
  });
  if (!scope) return { kind: "not_found" };
  if (!(await ownsRecord(session.user.id, scope.report))) return { kind: "forbidden" };
  const priceable = await resolvePriceableReport(session, scope.report.id);
  if (!priceable.ok) return { kind: "forbidden" };
  return { kind: "ok", scope };
}

/**
 * Change or delete a scope under its report's pricing lock, as saving one does
 * (app/api/scopes/route.ts): never once it is approved, and a client who was
 * asked about it is asked again (RA-8455).
 */
async function changeScope(
  id: string,
  userId: string,
  write: ((tx: Prisma.TransactionClient) => Promise<Scope>) | "delete",
) {
  return prisma.$transaction(async (tx) => {
    const mine = { id, report: { ...(await ownRecords(userId)) } };
    const found = await tx.scope.findFirst({ where: mine, select: { reportId: true } });
    if (found) await lockReportForPricing(tx, found.reportId);
    const before = found && (await tx.scope.findFirst({ where: mine }));
    if (!before) {
      return {
        refused: { code: "NOT_FOUND", message: "Not found", status: 404 },
      } as const;
    }
    const freeze = await readPricingFreeze(tx, before.reportId);
    if (freeze.scopeApproved || freeze.estimateFrozen) {
      return {
        refused: {
          code: "CONFLICT",
          message:
            "Approved scope content is immutable. Use the scope variation workflow for changes.",
          status: 409,
        },
      } as const;
    }
    const retire = () => retireAnswersToScope(tx, before.reportId, id, userId);
    if (write === "delete") {
      await retire();
      await tx.scope.delete({ where: { id } });
      return { scope: null } as const;
    }
    const scope = await write(tx);
    if (scopeChanged(before, scope)) await retire();
    return { scope } as const;
  });
}

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(_request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }
    // RA-8494: the whole answer is money; a technician is refused before any query.
    const priceGate = await assertMoneyViewer(session);
    if (!priceGate.ok) {
      return apiError(_request, {
        code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: priceGate.reason,
        status: priceGate.status,
      });
    }
    const { id } = await params;

    const result = await loadScopeForUser(id, {
      user: { id: session.user.id },
    });
    if (result.kind !== "ok") {
      return apiError(_request, {
        code: "NOT_FOUND",
        message: "Not found",
        status: 404,
      });
    }

    return NextResponse.json({ scope: result.scope });
  } catch (error) {
    return fromException(_request, error, { stage: "get" });
  }
}

export async function PATCH(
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
    // RA-8494: the whole answer is money; a technician is refused before any query.
    const priceGate = await assertMoneyViewer(session);
    if (!priceGate.ok) {
      return apiError(request, {
        code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: priceGate.reason,
        status: priceGate.status,
      });
    }
    const { id } = await params;

    const result = await loadScopeForUser(id, {
      user: { id: session.user.id },
    });
    if (result.kind !== "ok") {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Not found",
        status: 404,
      });
    }

    const rawPatch = await request.json().catch(() => ({}));
    const body: Record<string, unknown> =
      rawPatch && typeof rawPatch === "object" && !Array.isArray(rawPatch)
        ? rawPatch
        : {};

    // Whitelist editable fields — never let client patch reportId or id.
    const editable = [
      "scopeType",
      "siteVariables",
      "labourParameters",
      "equipmentParameters",
      "chemicalApplication",
      "timeCalculations",
      "summary",
      "complianceNotes",
      "assumptions",
    ] as const;

    const data: Record<string, unknown> = {};
    for (const key of editable) {
      if (key in body) data[key] = body[key];
    }

    if (Object.keys(data).length === 0) {
      return apiError(request, {
        code: "VALIDATION",
        message: "No editable fields provided",
        status: 400,
      });
    }

    const outcome = await changeScope(id, session.user.id, (tx) =>
      tx.scope.update({ where: { id }, data }),
    );
    if (outcome.refused) return apiError(request, outcome.refused);

    return NextResponse.json({ scope: outcome.scope });
  } catch (error) {
    return fromException(request, error, { stage: "patch" });
  }
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(_request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }
    // RA-8494: the whole answer is money; a technician is refused before any query.
    const priceGate = await assertMoneyViewer(session);
    if (!priceGate.ok) {
      return apiError(_request, {
        code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: priceGate.reason,
        status: priceGate.status,
      });
    }
    const { id } = await params;

    const result = await loadScopeForUser(id, {
      user: { id: session.user.id },
    });
    if (result.kind !== "ok") {
      return apiError(_request, {
        code: "NOT_FOUND",
        message: "Not found",
        status: 404,
      });
    }

    const outcome = await changeScope(id, session.user.id, "delete");
    if (outcome.refused) return apiError(_request, outcome.refused);
    return NextResponse.json({ deleted: true, id });
  } catch (error) {
    return fromException(_request, error, { stage: "delete" });
  }
}
