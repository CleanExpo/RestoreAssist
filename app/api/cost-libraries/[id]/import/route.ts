import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import {
  COST_ITEM_RATE_RULE,
  parseCostItemRate,
} from "@/lib/pricing/cost-item-rate-rule";

/**
 * A string that is not blank, kept exactly as written (RA-8401: an exported
 * file imports back unchanged, edge spaces included); null for anything else.
 */
function requiredText(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  return value;
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorised",
      status: 401,
    });
  }

  // RA-8602: a cost library is a price list. Only an owner or manager
  // may change it; checked before any query.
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

  // RA-1266: bulk import of cost items — retry without idempotency would
  // attempt to re-insert; skipDuplicates catches most of it but idempotency
  // returns the original response with the true skipped count.
  return withIdempotency(request, userId, async (rawBody) => {
    try {
      const library = await prisma.costLibrary.findFirst({
        where: { id, userId },
      });
      if (!library) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Library not found",
          status: 404,
        });
      }

      let body: {
        items?: Array<{
          category?: unknown;
          description?: unknown;
          unit?: unknown;
          rate?: unknown;
        }>;
      } = {};
      try {
        const parsed = rawBody ? JSON.parse(rawBody) : {};
        body =
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? parsed
            : {};
      } catch {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid JSON body",
          status: 400,
        });
      }
      const { items } = body;

      if (!Array.isArray(items) || items.length === 0) {
        return apiError(request, {
          code: "VALIDATION",
          message: "No items provided",
          status: 400,
        });
      }

      // RA-9101: every row meets the one rate rule; a row that does not is
      // left out and named in `rejected`, never saved with a bad price.
      const valid: Array<{
        category: string;
        description: string;
        unit: string;
        rate: number;
      }> = [];
      const rejected: Array<{ row: number; reason: string }> = [];
      items.forEach((i, index) => {
        const row = index + 1;
        if (!i || typeof i !== "object") {
          rejected.push({ row, reason: "Row is not an item" });
          return;
        }
        const description = requiredText(i.description);
        const unit = requiredText(i.unit);
        const category =
          i.category === undefined || i.category === null
            ? "Uncategorised"
            : requiredText(i.category);
        if (description === null || unit === null || category === null) {
          rejected.push({
            row,
            reason:
              "Description and unit must be text; category must be text if given",
          });
          return;
        }
        const rate = parseCostItemRate(i.rate);
        if (rate === null) {
          rejected.push({ row, reason: COST_ITEM_RATE_RULE });
          return;
        }
        valid.push({ category, description, unit, rate });
      });
      const skipped = rejected.length;

      const created =
        valid.length > 0
          ? await prisma.costItem.createMany({
              data: valid.map((i) => ({ libraryId: id, ...i })),
              skipDuplicates: true,
            })
          : { count: 0 };

      return NextResponse.json({ imported: created.count, skipped, rejected });
    } catch (error) {
      return fromException(request, error, { stage: "import" });
    }
  });
}
