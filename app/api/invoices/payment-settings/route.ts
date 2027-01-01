/**
 * GET/PUT /api/invoices/payment-settings — how this business takes payment.
 *
 * Founder ruling, Phill McGurk, 17/12/2026: every licence can record invoice
 * payments and set how its clients pay. No add-on is checked here.
 *
 * Scope: the settings row belongs to the business owner (getOrganizationOwner).
 * Any caller who may see money can read it; only the owner can change it. The
 * caller can never name another business: the owner id is derived from the
 * session, never taken from the request.
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import {
  PAYMENT_SETTINGS_SELECT,
  paymentSettingsOwnerId,
  validatePaymentSettings,
} from "@/lib/invoices/payment-settings";

export async function GET(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    const gate = await assertMoneyViewer(session);
    if (!gate.ok) {
      return apiError(request, {
        code: gate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: gate.reason,
        status: gate.status,
      });
    }
    const userId = session!.user!.id as string;
    const ownerId = await paymentSettingsOwnerId(userId);
    const settings = await prisma.businessPaymentSettings.findUnique({
      where: { userId: ownerId },
      select: PAYMENT_SETTINGS_SELECT,
    });
    return NextResponse.json({
      data: { settings, canEdit: ownerId === userId },
    });
  } catch (error) {
    return fromException(request, error);
  }
}

export async function PUT(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    const gate = await assertMoneyViewer(session);
    if (!gate.ok) {
      return apiError(request, {
        code: gate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: gate.reason,
        status: gate.status,
      });
    }
    const userId = session!.user!.id as string;
    const ownerId = await paymentSettingsOwnerId(userId);
    if (ownerId !== userId) {
      return apiError(request, {
        code: "FORBIDDEN",
        message: "Only the business owner can change how clients pay",
        status: 403,
      });
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiError(request, {
        code: "VALIDATION",
        message: "Invalid JSON body",
        status: 400,
      });
    }
    const parsed = validatePaymentSettings(body);
    if (!parsed.ok) {
      return apiError(request, {
        code: "VALIDATION",
        message: parsed.error,
        status: 400,
      });
    }
    // Payments are sent to Xero only from the moment it is switched on, so a
    // payment the bookkeeper already entered in Xero is never doubled.
    const before = await prisma.businessPaymentSettings.findUnique({
      where: { userId: ownerId },
      select: { pushPaymentsToXero: true, pushPaymentsFrom: true },
    });
    const pushPaymentsFrom = parsed.value.pushPaymentsToXero
      ? before?.pushPaymentsToXero && before.pushPaymentsFrom
        ? before.pushPaymentsFrom
        : new Date()
      : null;
    const data = { ...parsed.value, pushPaymentsFrom };
    const settings = await prisma.businessPaymentSettings.upsert({
      where: { userId: ownerId },
      create: { userId: ownerId, ...data },
      update: data,
      select: PAYMENT_SETTINGS_SELECT,
    });
    return NextResponse.json({ data: { settings, canEdit: true } });
  } catch (error) {
    return fromException(request, error);
  }
}
