import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { findClientByEmail } from "@/lib/clients/keep-client-details";
import { emailWouldChange, lowerPlainEmail } from "@/lib/validation/email";
import { isGone } from "@/lib/reports/report-customer";
import { sanitizeString } from "@/lib/sanitize";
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
import { ownRecords } from "@/lib/auth/own-records";
import { EXCLUDED_FROM_REVENUE } from "@/lib/invoice-status";
import { scheduleZohoCustomerPush } from "@/lib/integrations/zoho/queue";
import {
  recordPulseAddressLock,
  recordPulseOptOut,
} from "@/lib/pulse/opt-out";
import { moneySafe } from "@/lib/auth/redact-money";

const MAX_REPORT_ROWS = 200;

/** Another client of this business has the email. */
class MailboxTakenError extends Error {}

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
    // What is not sent was not edited, and stays as somebody else may have
    // just saved it.
    const sent = (field: string) => body[field] !== undefined;
    const name = sanitizeString(body.name, 200);
    // Kept as typed: an encoded apostrophe is an address mail cannot reach.
    const typedEmail = lowerPlainEmail(typeof body.email === "string" ? body.email : "");
    // The address the form was opened with. One nobody typed over is not an
    // edit, and must not put back what somebody has corrected since.
    const loadedEmail =
      typeof body.loadedEmail === "string" ? lowerPlainEmail(body.loadedEmail) : null;
    const untouched = typedEmail === loadedEmail;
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
    if (!untouched && emailWouldChange(typedEmail)) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Enter a valid email address",
        status: 400,
        fields: { email: "Enter a valid email address" },
      });
    }

    if ((sent("name") && !name) || !typedEmail) {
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
        ...(await ownRecords(session.user.id)),
      },
    });

    if (!existingClient) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Client not found",
        status: 404,
      });
    }

    if (loadedEmail !== null && !untouched && loadedEmail !== lowerPlainEmail(existingClient.email)) {
      return apiError(request, {
        code: "CONFLICT",
        message:
          "This client's email has changed since you opened it. Reload the page, then make your change again",
        status: 409,
        stage: "client-changed",
      });
    }
    const email = untouched ? existingClient.email : typedEmail;
    const emailChanged = email !== existingClient.email;
    const clientData = {
      ...(sent("name") ? { name } : {}),
      // Left alone unless it changes, so one corrected a moment ago stays.
      ...(emailChanged ? { email } : {}),
      ...(sent("phone") ? { phone } : {}),
      ...(sent("address") ? { address } : {}),
      ...(sent("company") ? { company } : {}),
      ...(sent("contactPerson") ? { contactPerson } : {}),
      ...(sent("notes") ? { notes } : {}),
      ...(sent("status") ? { status } : {}),
      // Only ever sets it. A client's withdrawal is theirs to give, so a
      // contractor's form can record one but can never clear one.
      ...(body.pulseOptOut === true ? { pulseOptOut: true } : {}),
      // P1 #10 — only set when the field appeared in the payload, so an
      // omitted field leaves the existing value untouched. An explicit
      // null clears it (back to RA defaults at render time).
      ...(brandLogoUrl !== undefined ? { brandLogoUrl } : {}),
      ...(brandPrimaryColor !== undefined ? { brandPrimaryColor } : {}),
    };
    const own = await ownRecords(session.user.id);
    // RA-8535: compared without case, so "Jo@X.com" and "jo@x.com" are one
    // person, and one at a time for each mailbox, as every import and sync
    // does. The stored value is whatever this request sends.
    const checkMailbox = async (tx: Prisma.TransactionClient) => {
      const holder = await findClientByEmail(tx, { ...own, id: { not: id } }, email);
      if (holder) throw new MailboxTakenError();
    };
    const writeClient = (db: Pick<typeof prisma, "client">) =>
      db.client.update({
        // The address it was checked against, when that is what changes.
        where: { id, ...own, ...(emailChanged ? { email: existingClient.email } : {}) },
        data: clientData,
        include: {
          _count: {
            select: { reports: true },
          },
        },
      });

    const lockReplacedAddress = existingClient.pulseOptOut && emailChanged;
    const optsOut = body.pulseOptOut === true && !existingClient.pulseOptOut;

    let client;
    try {
      // All of it or none: a refused edit records nothing about the address.
      client =
        emailChanged || optsOut
          ? await prisma.$transaction(async (tx) => {
              if (emailChanged) await checkMailbox(tx);
              if (optsOut) {
                console.info("[pulse:opt-out]", {
                  clientId: id,
                  source: "contractor",
                  userId: session.user.id,
                });
                await recordPulseOptOut({
                  clientId: id,
                  ownerUserId: session.user.id,
                  email,
                  optOutNamedClient: true,
                  db: tx,
                });
              }
              // Lock the withdrawn address and replace the email together: a
              // missing writer must not leave the old address free to mail.
              if (lockReplacedAddress) {
                await recordPulseAddressLock({
                  ownerUserId: session.user.id,
                  email: existingClient.email,
                  sourceClientId: id,
                  requireOrganisation: true,
                  db: tx,
                });
              }
              return writeClient(tx);
            })
          : await writeClient(prisma);
    } catch (error) {
      if (isGone(error)) {
        if (!(await prisma.client.findFirst({ where: { id, ...own }, select: { id: true } }))) {
          return apiError(request, { code: "NOT_FOUND", message: "Client not found", status: 404 });
        }
        return apiError(request, {
          code: "CONFLICT",
          message:
            "This client's email has changed since you opened it. Reload the page, then make your change again",
          status: 409,
          stage: "client-changed",
        });
      }
      if (!(error instanceof MailboxTakenError)) throw error;
      return apiError(request, {
        code: "CONFLICT",
        message: "Client with this email already exists",
        status: 409,
      });
    }

    scheduleZohoCustomerPush(session.user.id, {
      id: client.id,
      name: client.name,
      email: client.email,
      phone: client.phone,
      address: client.address,
      company: client.company,
      updatedAt: client.updatedAt,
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
        ...(await ownRecords(session.user.id)),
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
      where: { id, ...(await ownRecords(session.user.id)) },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    return fromException(request, error, { stage: "client-delete" });
  }
}
