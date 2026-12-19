/**
 * /api/clients/[id]/insurer-issued-invoices — invoices an insurer client
 * issued to the restorer (RCTI). See lib/invoices/insurer-issued.ts.
 *
 * Only for a client the business has set up as an insurer. Owners and
 * managers only (it is money). Scoped to the caller's own clients, the same
 * scope as the client routes.
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { Prisma } from "@prisma/client";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import { resolveUserGstTreatment } from "@/lib/gst/resolve-user-gst";
import { validateRcti } from "@/lib/invoices/insurer-issued";

type Params = { params: Promise<{ id: string }> };

async function gate(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return {
      error: apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 }),
    } as const;
  }
  const money = await assertMoneyViewer(session);
  if (!money.ok) {
    return {
      error: apiError(request, {
        code: money.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: money.reason,
        status: money.status,
      }),
    } as const;
  }
  return { userId: session.user.id } as const;
}

async function insurerClient(request: NextRequest, id: string, userId: string) {
  const client = await prisma.client.findFirst({
    where: { id, userId },
    select: { id: true, name: true, clientKind: true },
  });
  if (!client) {
    return {
      error: apiError(request, { code: "NOT_FOUND", message: "Client not found", status: 404 }),
    } as const;
  }
  if (client.clientKind !== "INSURER") {
    return {
      error: apiError(request, {
        code: "CONFLICT",
        message:
          "Insurer-issued invoices are only for a client you have set up as an insurer",
        status: 409,
      }),
    } as const;
  }
  return { client } as const;
}

export async function GET(request: NextRequest, { params }: Params) {
  try {
    const g = await gate(request);
    if ("error" in g) return g.error;
    const { id } = await params;
    const c = await insurerClient(request, id, g.userId);
    if ("error" in c) return c.error;
    const where = { userId: g.userId, clientId: id };
    const invoices = await prisma.insurerIssuedInvoice.findMany({
      where,
      select: {
        id: true,
        rctiNumber: true,
        issueDate: true,
        subtotalExGST: true,
        gstAmount: true,
        totalIncGST: true,
        reportId: true,
        overrideReason: true,
        createdAt: true,
      },
      orderBy: { issueDate: "desc" },
      take: 100,
    });
    const total = await prisma.insurerIssuedInvoice.count({ where });
    return NextResponse.json({ data: { invoices, total } });
  } catch (error) {
    return fromException(request, error, { stage: "insurer-issued-list" });
  }
}

export async function POST(request: NextRequest, { params }: Params) {
  try {
    const g = await gate(request);
    if ("error" in g) return g.error;
    const { id } = await params;
    const c = await insurerClient(request, id, g.userId);
    if ("error" in c) return c.error;

    const { country } = await resolveUserGstTreatment(g.userId);
    const parsed = validateRcti(await request.json().catch(() => null), country);
    if (!parsed.ok) {
      return apiError(request, { code: "VALIDATION", message: parsed.error, status: 400 });
    }
    const v = parsed.value;

    if (v.reportId) {
      const report = await prisma.report.findFirst({
        where: { id: v.reportId, userId: g.userId },
        select: { id: true },
      });
      if (!report) {
        return apiError(request, { code: "NOT_FOUND", message: "Job not found", status: 404 });
      }
      // One tax invoice per supply: if the restorer already issued their own
      // for this job, they must say why before recording the insurer's too.
      const own = await prisma.invoice.findFirst({
        where: {
          reportId: v.reportId,
          userId: g.userId,
          status: { notIn: ["DRAFT", "CANCELLED"] },
        },
        select: { invoiceNumber: true },
      });
      if (own && !v.overrideReason) {
        return apiError(request, {
          code: "CONFLICT",
          message: `You already issued tax invoice ${own.invoiceNumber} for this job. Two tax invoices for the same work can double the GST. Cancel or credit yours, or record why both stand.`,
          status: 409,
          // The panel opens its reason box on this field, not on the wording.
          fields: { overrideReason: "Say why both tax invoices stand" },
        });
      }
    }

    try {
      const created = await prisma.insurerIssuedInvoice.create({
        data: {
          userId: g.userId,
          clientId: id,
          insurerName: c.client.name,
          reportId: v.reportId,
          rctiNumber: v.rctiNumber,
          issueDate: v.issueDate,
          subtotalExGST: v.subtotalExGST,
          gstAmount: v.gstAmount,
          totalIncGST: v.totalIncGST,
          overrideReason: v.overrideReason,
        },
        select: { id: true, rctiNumber: true, totalIncGST: true },
      });
      return NextResponse.json({ data: created }, { status: 201 });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        return apiError(request, {
          code: "CONFLICT",
          message: `Insurer invoice ${v.rctiNumber} is already recorded for this client`,
          status: 409,
        });
      }
      throw e;
    }
  } catch (error) {
    return fromException(request, error, { stage: "insurer-issued-create" });
  }
}
