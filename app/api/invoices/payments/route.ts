import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { PaymentMethod } from "@prisma/client";
import { apiError, fromException } from "@/lib/api-errors";
import { placeOf, readPlace } from "@/lib/invoices/page-place";
import { resolveInvoiceWriteReach } from "@/lib/auth/assert-tenancy";
import { billingTimeZone } from "@/lib/invoices/billing-day";
import { betweenDays, onBusinessDays } from "@/lib/invoices/written-day";
import { assertMoneyViewer } from "@/lib/auth/redact-money";

const MAX_PAYMENTS = 200;

export async function GET(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id)
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  // RA-8494: prices only for a caller who may see money (never a technician).
  const priceGate = await assertMoneyViewer(session);
  if (!priceGate.ok) {
    return apiError(request, {
      code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
      message: priceGate.reason,
      status: priceGate.status,
    });
  }

  const { searchParams } = new URL(request.url);
  const from = searchParams.get("from");
  const to = searchParams.get("to");
  const method = searchParams.get("method");
  const reconciled = searchParams.get("reconciled");
  const after = searchParams.get("after");

  try {
    const reach = await resolveInvoiceWriteReach(session);
    if (!reach.ok) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: reach.reason,
        status: reach.status,
      });
    }
    const where: any = {
      invoice: reach.data,
    };
    const timeZone = await billingTimeZone(session.user.id);
    const range = betweenDays(from, to, timeZone);
    const last = after === null ? undefined : readPlace(after);
    const wrong = !range
      ? "from and to must be dates, in that order"
      : last === null
        ? "after must come from the page before"
        : method && !(method in PaymentMethod)
          ? "method must be a payment method"
          : reconciled && reconciled !== "true" && reconciled !== "false"
            ? "reconciled must be true or false"
            : null;
    if (wrong) {
      return apiError(request, { code: "VALIDATION", message: wrong, status: 400 });
    }
    if (from || to) where.paymentDate = range;
    // The next page starts after the last one shown, whatever was added since.
    if (last) {
      where.OR = [
        { paymentDate: { lt: last.at } },
        { paymentDate: last.at, id: { lt: last.id } },
      ];
    }
    if (method) where.paymentMethod = method;
    if (reconciled === "true") where.reconciled = true;
    if (reconciled === "false") where.reconciled = false;

    const payments = await prisma.invoicePayment.findMany({
      where,
      include: {
        invoice: {
          select: {
            invoiceNumber: true,
            id: true,
            invoiceDate: true,
            customerName: true,
          },
        },
      },
      orderBy: [{ paymentDate: "desc" }, { id: "desc" }],
      take: MAX_PAYMENTS + 1,
    });
    const page = payments.slice(0, MAX_PAYMENTS);
    const end = page.at(-1);
    const more = end !== undefined && payments.length > MAX_PAYMENTS;
    return NextResponse.json({
      payments: page.map((payment) => ({
        ...onBusinessDays(payment, timeZone),
        invoice: payment.invoice && onBusinessDays(payment.invoice, timeZone),
      })),
      next: more ? placeOf(end.paymentDate, end.id) : null,
      // For a page opened before it could ask for the rest, to say so.
      truncated: more,
      timeZone,
    });
  } catch (error) {
    return fromException(request, error, { stage: "list-payments" });
  }
}

export async function PATCH(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id)
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  // RA-8494: prices only for a caller who may see money (never a technician).
  const priceGate = await assertMoneyViewer(session);
  if (!priceGate.ok) {
    return apiError(request, {
      code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
      message: priceGate.reason,
      status: priceGate.status,
    });
  }

  try {
    const body = await request.json();
    const { id, reconciled } = body;

    if (!id)
      return apiError(request, {
        code: "VALIDATION",
        message: "Payment ID required",
        status: 400,
      });

    const reach = await resolveInvoiceWriteReach(session);
    if (!reach.ok) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: reach.reason,
        status: reach.status,
      });
    }
    // Verify the payment is within reach via its invoice
    const existing = await prisma.invoicePayment.findFirst({
      where: {
        id,
        invoice: reach.data,
      },
    });

    if (!existing)
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Payment not found",
        status: 404,
      });

    const updated = await prisma.invoicePayment.update({
      where: { id, invoice: reach.data },
      data: {
        reconciled: reconciled ?? true,
        reconciledAt: reconciled !== false ? new Date() : null,
        reconciledBy: reconciled !== false ? session.user.id : null,
      },
    });

    return NextResponse.json({ payment: updated });
  } catch (error) {
    return fromException(request, error, { stage: "update-payment" });
  }
}
