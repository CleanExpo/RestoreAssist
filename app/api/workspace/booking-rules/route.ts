/**
 * The business's booking rules (founder ruling 17/12/2026): "It's their
 * business. We just give them the options."
 *
 * GET   — current rules
 * PATCH — change any of them (owners and managers with workspace.settings)
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { checkPaymentGate } from "@/lib/workspace/payment-gate";
import { hasPermission } from "@/lib/workspace/permissions";
import { apiError, fromException } from "@/lib/api-errors";
import { normaliseRules, RULE_SELECT } from "@/lib/authority-forms/booking-rules";

const BOOLEAN_KEYS = [
  "autoSendAuthorityForm",
  "authorityFormIncludeRates",
  "bookingRequiresSignedAuthority",
  "bookingRequiresDeposit",
] as const;

export async function GET(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 });
    }
    const gate = await checkPaymentGate(session.user.id);
    if (!gate.allowed) return gate.response;
    const row = await prisma.workspace.findUnique({
      where: { id: gate.workspace.id },
      select: RULE_SELECT,
    });
    return NextResponse.json({ data: normaliseRules(row) });
  } catch (error) {
    return fromException(request, error, { stage: "booking-rules-get" });
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 });
    }
    const userId = session.user.id;
    const gate = await checkPaymentGate(userId);
    if (!gate.allowed) return gate.response;
    if (!(await hasPermission(userId, gate.workspace.id, "workspace.settings"))) {
      return apiError(request, {
        code: "FORBIDDEN",
        message: "Only the owner or a manager can change the booking rules",
        status: 403,
      });
    }
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return apiError(request, { code: "VALIDATION", message: "Invalid request body", status: 400 });
    }

    const data: Record<string, unknown> = {};
    for (const key of BOOLEAN_KEYS) {
      if (key in body) {
        if (typeof body[key] !== "boolean") {
          return apiError(request, { code: "VALIDATION", message: `${key} must be true or false`, status: 400 });
        }
        data[key] = body[key];
      }
    }
    if ("bookingDepositMode" in body) {
      const v = body.bookingDepositMode;
      if (v !== null && v !== "FIXED" && v !== "PERCENT") {
        return apiError(request, { code: "VALIDATION", message: "bookingDepositMode must be FIXED or PERCENT", status: 400 });
      }
      data.bookingDepositMode = v;
    }
    if ("bookingDepositCents" in body) {
      const v = body.bookingDepositCents;
      if (v !== null && (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 100_000_000)) {
        return apiError(request, { code: "VALIDATION", message: "bookingDepositCents must be a whole number of cents", status: 400 });
      }
      data.bookingDepositCents = v;
    }
    if ("bookingDepositPercent" in body) {
      const v = body.bookingDepositPercent;
      if (v !== null && (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 100)) {
        return apiError(request, { code: "VALIDATION", message: "bookingDepositPercent must be 1 to 100", status: 400 });
      }
      data.bookingDepositPercent = v;
    }
    if ("bookingOverrideRole" in body) {
      const v = body.bookingOverrideRole;
      if (v !== "OWNER" && v !== "OWNER_OR_MANAGER") {
        return apiError(request, { code: "VALIDATION", message: "bookingOverrideRole must be OWNER or OWNER_OR_MANAGER", status: 400 });
      }
      data.bookingOverrideRole = v;
    }
    if ("firstReportRelease" in body) {
      const v = body.firstReportRelease;
      if (v !== "NONE" && v !== "DEPOSIT_PAID" && v !== "FULL_PAID") {
        return apiError(request, { code: "VALIDATION", message: "firstReportRelease must be NONE, DEPOSIT_PAID or FULL_PAID", status: 400 });
      }
      data.firstReportRelease = v;
    }
    if (Object.keys(data).length === 0) {
      return apiError(request, { code: "VALIDATION", message: "No booking rules to update", status: 400 });
    }

    const row = await prisma.workspace.update({
      where: { id: gate.workspace.id },
      data,
      select: RULE_SELECT,
    });
    return NextResponse.json({ data: normaliseRules(row) });
  } catch (error) {
    return fromException(request, error, { stage: "booking-rules-patch" });
  }
}
