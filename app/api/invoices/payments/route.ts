import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { resolveInvoiceWriteReach } from "@/lib/auth/assert-tenancy";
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
    if (from)
      where.paymentDate = { ...(where.paymentDate || {}), gte: new Date(from) };
    if (to)
      where.paymentDate = { ...(where.paymentDate || {}), lte: new Date(to) };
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
            client: { select: { name: true } },
          },
        },
      },
      orderBy: { paymentDate: "desc" },
      take: MAX_PAYMENTS + 1,
    });
    return NextResponse.json({
      payments: payments.slice(0, MAX_PAYMENTS),
      truncated: payments.length > MAX_PAYMENTS,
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
