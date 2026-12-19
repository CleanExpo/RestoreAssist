import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { sanitizeString } from "@/lib/sanitize";
import { z } from "zod";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import {
  COST_ITEM_RATE_RULE,
  parseCostItemRate,
} from "@/lib/pricing/cost-item-rate-rule";

/**
 * POST /api/cost-libraries/promote
 *
 * Promotes a custom line item (added on the fly inside an estimate) into the
 * user's reusable CostLibrary so it appears on future jobs without re-typing.
 *
 * If the user has no libraries yet, creates a "My Library" default and
 * upserts the item into it. If an item with the same category+description
 * already exists in the target library, updates its rate/unit instead of
 * duplicating.
 */

const promoteSchema = z.object({
  category: z.string().min(1).max(100),
  description: z.string().min(1).max(500),
  rate: z.unknown().transform((value, ctx) => {
    const rate = parseCostItemRate(value);
    if (rate === null) {
      ctx.addIssue({ code: "custom", message: COST_ITEM_RATE_RULE });
      return z.NEVER;
    }
    return rate;
  }),
  unit: z.string().min(1).max(50),
  libraryId: z.string().optional(),
});

export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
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

  // RA-1266: guard double-promote of the same line item.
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
      const parsed = promoteSchema.safeParse(body);
      if (!parsed.success) {
        // RA-1548 — left raw: rich 422 with `issues` array sibling (zod
        // error details the client renders per-field); envelope has no slot.
        return NextResponse.json(
          { error: "Validation failed", issues: parsed.error.issues },
          { status: 422 },
        );
      }

      const category = sanitizeString(parsed.data.category);
      const description = sanitizeString(parsed.data.description);
      const unit = sanitizeString(parsed.data.unit);
      const { rate, libraryId } = parsed.data;

      // RA-9101: a named library must be the caller's own. When it is not
      // found, answer 404 and never fall back to another library, or the
      // item lands somewhere the caller did not ask for.
      if (libraryId !== undefined) {
        const named = await prisma.costLibrary.findFirst({
          where: { id: libraryId, userId: userId },
          select: { id: true },
        });
        if (!named) {
          return apiError(request, {
            code: "NOT_FOUND",
            message: "Cost library not found",
            status: 404,
          });
        }
      }

      // Target library: the named one, else the user's default, else any of
      // theirs, else a new default.
      let library =
        libraryId !== undefined
          ? { id: libraryId }
          : await prisma.costLibrary.findFirst({
              where: { userId: userId, isDefault: true },
              select: { id: true },
            });

      if (!library) {
        library = await prisma.costLibrary.findFirst({
          where: { userId: userId },
          select: { id: true },
        });
      }

      if (!library) {
        library = await prisma.costLibrary.create({
          data: {
            userId: userId,
            name: "My Library",
            region: "AU",
            isDefault: true,
          },
          select: { id: true },
        });
      }

      // Dedupe on (libraryId, category, description) — update rate/unit if it already exists
      const existing = await prisma.costItem.findFirst({
        where: {
          libraryId: library.id,
          category,
          description,
        },
        select: { id: true },
      });

      const item = existing
        ? await prisma.costItem.update({
            where: { id: existing.id },
            data: { rate, unit },
            select: {
              id: true,
              category: true,
              description: true,
              rate: true,
              unit: true,
            },
          })
        : await prisma.costItem.create({
            data: { libraryId: library.id, category, description, rate, unit },
            select: {
              id: true,
              category: true,
              description: true,
              rate: true,
              unit: true,
            },
          });

      return NextResponse.json({
        item,
        libraryId: library.id,
        created: !existing,
      });
    } catch (error) {
      return fromException(request, error, { stage: "promote" });
    }
  });
}
