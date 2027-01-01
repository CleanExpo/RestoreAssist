/**
 * Numeric validation for invoice-level adjustment fields.
 *
 * Shared by the invoice create (POST `app/api/invoices/route.ts`) and edit
 * (PUT `app/api/invoices/[id]/route.ts`) handlers, which both apply these
 * fields directly into money arithmetic. A non-finite / negative / oversized
 * discount or shipping value would corrupt the persisted subtotal, GST and
 * total, so we reject it with a 400 VALIDATION before any total is computed.
 *
 * All money is in integer cents; percentages are 0–100.
 */

import { NextRequest, NextResponse } from "next/server";
import { apiError } from "@/lib/api-errors";
import { strictNumber } from "./strict-number";

/** The largest amount the database can hold, about $21.4 million. */
export const MAX_CENTS = 2_147_483_647;

export function totalTooLarge(request: NextRequest): NextResponse {
  return apiError(request, {
    code: "VALIDATION",
    message: "The invoice total is too large to save",
    status: 400,
  });
}

export interface InvoiceAdjustments {
  discountAmount?: unknown;
  discountPercentage?: unknown;
  shippingAmount?: unknown;
}

/** An emptied form field is no adjustment, the same as null. */
const isSent = (value: unknown) =>
  value !== undefined && value !== null && value !== "";

/**
 * Returns a 400 `apiError` NextResponse when an adjustment field is invalid,
 * or `null` when every provided field is acceptable.
 *
 * @param subtotalExGST computed line-item subtotal (cents); a fixed
 *   discountAmount may not exceed it.
 */
export function validateAdjustments(
  request: NextRequest,
  { discountAmount, discountPercentage, shippingAmount }: InvoiceAdjustments,
  subtotalExGST: number,
): NextResponse | null {
  if (isSent(discountAmount)) {
    const amount = strictNumber(discountAmount);
    if (!Number.isInteger(amount) || amount < 0 || amount > Math.min(Math.max(subtotalExGST, 0), MAX_CENTS)) {
      return apiError(request, {
        code: "VALIDATION",
        message:
          "discountAmount must be whole cents, no less than 0 and no greater than the subtotal",
        status: 400,
        fields: {
          discountAmount: "Must be between 0 and the subtotal",
        },
      });
    }
  }

  if (isSent(discountPercentage)) {
    const percent = strictNumber(discountPercentage);
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
      return apiError(request, {
        code: "VALIDATION",
        message: "discountPercentage must be a number between 0 and 100",
        status: 400,
        fields: {
          discountPercentage: "Must be between 0 and 100",
        },
      });
    }
    if (percent > 0 && subtotalExGST < 0) {
      return apiError(request, {
        code: "VALIDATION",
        message: "A discount cannot be taken off a reduction",
        status: 400,
        fields: { discountPercentage: "Must be 0 or left out" },
      });
    }
  }

  if (isSent(shippingAmount)) {
    const shipping = strictNumber(shippingAmount);
    if (!Number.isInteger(shipping) || shipping < 0 || shipping > MAX_CENTS) {
      return apiError(request, {
        code: "VALIDATION",
        message: "shippingAmount must be whole cents, no less than 0",
        status: 400,
        fields: {
          shippingAmount: "Must be whole cents, 0 or more",
        },
      });
    }
  }

  return null;
}
