import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { lockClientWrites } from "@/lib/clients/client-write-lock";
import { clientsHoldingEmail } from "@/lib/clients/match-client-for-intake";
import { lowerPlainEmail } from "@/lib/validation/email";
import { sanitizeForPostgresText, sanitizeString } from "@/lib/sanitize";
import { validateClientNotes } from "@/lib/clients/notes";
import { apiError, fromException } from "@/lib/api-errors";
import {
  brandLogoUrlSchema,
  brandPrimaryColorSchema,
} from "@/lib/clients/brand";
import {
  resolveClientReach,
  resolveInvoiceReach,
  resolveReportFinancialReach,
} from "@/lib/auth/assert-tenancy";
import { EXCLUDED_FROM_REVENUE } from "@/lib/invoice-status";
import { scheduleZohoCustomerPush } from "@/lib/integrations/zoho/queue";
import {
  recordPulseAddressLock,
  recordPulseOptOut,
} from "@/lib/pulse/opt-out";
import { moneySafe } from "@/lib/auth/redact-money";

const MAX_REPORT_ROWS = 200;

export async function GET(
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

    const { id } = await params;

    // RA-8535: the same reach as the client list (D-023), so anyone who sees a
    // client in the list can open it, and nobody else can. Merged with `AND`
    // so the reach clause cannot be overwritten.
    const reach = await resolveClientReach(session);
    if (!reach.ok) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: reach.reason,
        status: reach.status,
      });
    }

    const client = await prisma.client.findFirst({
      where: { AND: [{ id }, reach.data] },
      include: {
        reports: {
          select: {
            id: true,
            title: true,
            status: true,
            totalCost: true,
            createdAt: true,
            updatedAt: true,
            reportNumber: true,
            waterCategory: true,
            waterClass: true,
            affectedArea: true,
          },
          orderBy: { createdAt: "desc" },
          take: MAX_REPORT_ROWS,
        },
        _count: {
          select: { reports: true },
        },
      },
    });

    if (!client) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Client not found",
        status: 404,
      });
    }

    // A technician who owns this client still must not read a colleague's
    // money through it: invoices and report costs each take their own reach.
    const [invoiceReach, reportReach] = await Promise.all([
      resolveInvoiceReach(session),
      resolveReportFinancialReach(session),
    ]);
    if (!invoiceReach.ok || !reportReach.ok) {
      const denied = !invoiceReach.ok
        ? invoiceReach
        : (reportReach as typeof invoiceReach & { ok: false });
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: denied.reason,
        status: denied.status,
      });
    }

    const [invoiced, reportsWithCost] = await Promise.all([
      prisma.invoice.aggregate({
        where: {
          ...invoiceReach.data,
          clientId: id,
          status: { notIn: [...EXCLUDED_FROM_REVENUE] },
        },
        _sum: { totalIncGST: true },
        _count: true,
      }),
      prisma.report.findMany({
        where: {
          ...reportReach.data,
          id: { in: client.reports.map((report) => report.id) },
        },
        select: { id: true },
      }),
    ]);
    const costVisible = new Set(reportsWithCost.map((report) => report.id));

    const lastJob =
      client.reports.length > 0 ? client.reports[0].createdAt : null;

    // RA-8494: revenue and report costs go only to a caller who may see money.
    const body = {
      ...client,
      reports: client.reports.map((report) => ({
        ...report,
        totalCost: costVisible.has(report.id) ? report.totalCost : null,
      })),
      totalRevenue: (invoiced._sum.totalIncGST ?? 0) / 100,
      invoicedCount: invoiced._count,
      lastJob: lastJob ? new Date(lastJob).toLocaleDateString() : "Never",
      reportsCount: client._count.reports,
    };
    return NextResponse.json(await moneySafe(session, body));
  } catch (error) {
    return fromException(request, error, { stage: "client-get" });
  }
}

export async function PUT(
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

    const { id } = await params;
    const body = await request.json();
    const name = sanitizeString(body.name, 200);
    // Kept as typed: an encoded apostrophe is an address mail cannot reach.
    const typedEmail = typeof body.email === "string" ? body.email.trim() : "";
    const email = lowerPlainEmail(typedEmail);
    const phone = sanitizeString(body.phone, 50);
    const address = sanitizeString(body.address, 500);
    const company = sanitizeString(body.company, 200);
    const contactPerson = sanitizeString(body.contactPerson, 200);
    const notesResult = validateClientNotes(body.notes);
    const status = body.status;

    if (!notesResult.ok) {
      return apiError(request, {
        code: "VALIDATION",
        message: notesResult.message,
        status: 400,
        fields: { notes: notesResult.message },
      });
    }
    const notes = notesResult.value;
    // Refused, not cleaned: cleaning could turn it into someone else's address.
    if (email.length > 320 || sanitizeForPostgresText(typedEmail) !== typedEmail) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Enter a valid email address",
        status: 400,
        fields: { email: "Enter a valid email address" },
      });
    }

    if (!name || !email) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Name and email are required",
        status: 400,
      });
    }

    // P1 #10 — client co-brand fields. Both optional; explicit null clears
    // the value. Validation rejects HTTP / relative URLs and any color
    // that isn't 6-char hex with leading `#`.
    let brandLogoUrl: string | null | undefined = undefined;
    if (body.brandLogoUrl === null) {
      brandLogoUrl = null;
    } else if (typeof body.brandLogoUrl === "string") {
      const parsed = brandLogoUrlSchema.safeParse(body.brandLogoUrl);
      if (!parsed.success) {
        return apiError(request, {
          code: "VALIDATION",
          message: parsed.error.issues[0]?.message ?? "Invalid brandLogoUrl",
          status: 400,
        });
      }
      brandLogoUrl = parsed.data;
    }

    let brandPrimaryColor: string | null | undefined = undefined;
    if (body.brandPrimaryColor === null) {
      brandPrimaryColor = null;
    } else if (typeof body.brandPrimaryColor === "string") {
      const parsed = brandPrimaryColorSchema.safeParse(body.brandPrimaryColor);
      if (!parsed.success) {
        return apiError(request, {
          code: "VALIDATION",
          message:
            parsed.error.issues[0]?.message ?? "Invalid brandPrimaryColor",
          status: 400,
        });
      }
      brandPrimaryColor = parsed.data;
    }

    // Check if client exists and belongs to user
    const existingClient = await prisma.client.findFirst({
      where: {
        id,
        userId: session.user.id,
      },
    });

    if (!existingClient) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Client not found",
        status: 404,
      });
    }

    const staleResponse = () =>
      apiError(request, {
        code: "CONFLICT",
        message: "Someone else just changed this client. Reload the page and try again.",
        status: 409,
      });
    // The address the form was opened with. If it has changed since, saving
    // the form would put the old address back.
    if (typeof body.loadedEmail === "string" && body.loadedEmail !== existingClient.email) {
      return staleResponse();
    }

    // Check if email is being changed and if it conflicts with another client
    // RA-8535: compared without case, so "Jo@X.com" and "jo@x.com" are one
    // person. The stored value is whatever this request sends.
    const emailChanged = email !== existingClient.email;
    const findEmailConflict = (db: Pick<typeof prisma, "client">) =>
      db.client.findFirst({
        where: {
          email: { equals: email, mode: "insensitive" },
          userId: session.user.id,
          id: { not: id },
        },
      });
    const emailConflictResponse = () =>
      apiError(request, {
        code: "CONFLICT",
        message: "Client with this email already exists",
        status: 409,
      });
    if (emailChanged && (await findEmailConflict(prisma))) {
      return emailConflictResponse();
    }

    const clientData = (emailChanged: boolean) => ({
      name,
      // Left out when unchanged, so a slow save cannot undo a newer address.
      ...(emailChanged ? { email } : {}),
      phone,
      address,
      company,
      contactPerson,
      notes,
      status,
      // Only ever sets it. A client's withdrawal is theirs to give, so a
      // contractor's form can record one but can never clear one.
      ...(body.pulseOptOut === true ? { pulseOptOut: true } : {}),
      // P1 #10 — only set when the field appeared in the payload, so an
      // omitted field leaves the existing value untouched. An explicit
      // null clears it (back to RA defaults at render time).
      ...(brandLogoUrl !== undefined ? { brandLogoUrl } : {}),
      ...(brandPrimaryColor !== undefined ? { brandPrimaryColor } : {}),
    });
    const writeClient = (db: Pick<typeof prisma, "client">, emailChanged: boolean) =>
      db.client.update({
        // Writers that skip the lock below, such as an import, may have changed
        // the address: then nothing matches and nothing is saved.
        where: { id, userId: session.user.id, ...(emailChanged ? { email: existingClient.email } : {}) },
        data: clientData(emailChanged),
        include: {
          _count: {
            select: { reports: true },
          },
        },
      });

    // One transaction, so a refused or failed edit records nothing. Replacing
    // an email: check it again once no other screen can add it, and lock a
    // withdrawn address, because a missing writer must not leave the old
    // address free to mail.
    const client =
      emailChanged || (body.pulseOptOut === true && !existingClient.pulseOptOut)
        ? await prisma.$transaction(async (tx) => {
            await lockClientWrites(tx, session.user.id);
            // Read again under the lock: another edit may have replaced the
            // address or recorded a withdrawal since the first read.
            const current = await tx.client.findFirst({
              where: { id, userId: session.user.id },
              select: { email: true, pulseOptOut: true },
            });
            // A withdrawal belongs to the address it was given for, so never
            // carry one over to an address another edit has just put in.
            if (!current || current.email !== existingClient.email) return "stale" as const;
            const optingOut = body.pulseOptOut === true && !current.pulseOptOut;
            if (
              emailChanged &&
              ((await findEmailConflict(tx)) ||
                (await clientsHoldingEmail(tx, session.user.id, email)).some((held) => held.id !== id))
            ) {
              return null;
            }
            if (optingOut) {
              console.info("[pulse:opt-out]", {
                clientId: id,
                source: "contractor",
                userId: session.user.id,
              });
              await recordPulseOptOut({
                clientId: id,
                ownerUserId: session.user.id,
                email: emailChanged ? email : current.email,
                optOutNamedClient: true,
                db: tx,
              });
            }
            if (emailChanged && current.pulseOptOut) {
              await recordPulseAddressLock({
                ownerUserId: session.user.id,
                email: current.email,
                sourceClientId: id,
                requireOrganisation: true,
                db: tx,
              });
            }
            return writeClient(tx, emailChanged);
          }).catch((error: unknown) => {
            if (emailChanged && (error as { code?: string } | null)?.code === "P2025") return "stale" as const;
            throw error;
          })
        : await writeClient(prisma, false);
    if (client === "stale") return staleResponse();
    if (!client) return emailConflictResponse();

    scheduleZohoCustomerPush(session.user.id, {
      id: client.id,
      name: client.name,
      email: client.email,
      phone: client.phone,
      address: client.address,
      company: client.company,
    });

    return NextResponse.json({
      ...client,
      reportsCount: client._count.reports,
    });
  } catch (error) {
    return fromException(request, error, { stage: "client-put" });
  }
}

/**
 * RA-1267 / CLAUDE.md rule 18: PATCH alias.
 * PUT is preserved for backwards compatibility with existing dashboard
 * code; PATCH is the REST-correct verb for partial updates and is what
 * new code should use. Both delegate to the same handler.
 */
export const PATCH = PUT;

export async function DELETE(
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

    const { id } = await params;

    // Check if client exists and belongs to user
    const existingClient = await prisma.client.findFirst({
      where: {
        id,
        userId: session.user.id,
      },
    });

    if (!existingClient) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Client not found",
        status: 404,
      });
    }

    // Check if client has reports
    const reportCount = await prisma.report.count({
      where: { clientId: id },
    });

    if (reportCount > 0) {
      return apiError(request, {
        code: "CONFLICT",
        message:
          "Cannot delete client with existing reports. Please archive instead.",
        status: 409,
      });
    }

    await prisma.client.delete({
      where: { id, userId: session.user.id },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    return fromException(request, error, { stage: "client-delete" });
  }
}
