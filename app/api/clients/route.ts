import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { getApiSession } from "@/lib/auth/get-api-session";
import { prisma } from "@/lib/prisma";
import { lockClientWrites } from "@/lib/clients/client-write-lock";
import { clientsHoldingEmail } from "@/lib/clients/match-client-for-intake";
import { withIdempotency } from "@/lib/idempotency";
import { sanitizeForPostgresText } from "@/lib/sanitize";
import { validateClientNotes } from "@/lib/clients/notes";
import { apiError, fromException } from "@/lib/api-errors";
import {
  resolveClientReach,
  resolveInvoiceReach,
} from "@/lib/auth/assert-tenancy";
import { EXCLUDED_FROM_REVENUE } from "@/lib/invoice-status";
import { scheduleZohoCustomerPush } from "@/lib/integrations/zoho/queue";
import { moneySafe } from "@/lib/auth/redact-money";

export async function GET(request: NextRequest) {
  try {
    const session = await getApiSession(request);

    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const { searchParams } = new URL(request.url);
    const search = searchParams.get("search");
    const status = searchParams.get("status");
    // RA-1307 — bound pagination so ?page=-1 or ?limit=1e9 can't force
    // negative skip (Prisma throws) or unbounded result sets (OOM risk).
    const page = Math.max(1, parseInt(searchParams.get("page") || "1") || 1);
    const limit = Math.min(
      100,
      Math.max(1, parseInt(searchParams.get("limit") || "10") || 10),
    );
    const skip = (page - 1) * limit;

    // RA-7582 / D-023: reach is the caller's organisation, not the caller.
    // Held in `AND` because the search below assigns `where.OR` outright, which
    // would erase a tenancy clause written directly onto `OR`.
    const reach = await resolveClientReach(session);
    if (!reach.ok) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: reach.reason,
        status: reach.status,
      });
    }
    const where: any = { ...reach.data };

    if (search) {
      where.OR = [
        { name: { contains: search, mode: "insensitive" } },
        { email: { contains: search, mode: "insensitive" } },
        { phone: { contains: search, mode: "insensitive" } },
        { company: { contains: search, mode: "insensitive" } },
      ];
    }

    if (status) {
      where.status = status;
    }

    const [clients, total] = await Promise.all([
      prisma.client.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
      }),
      prisma.client.count({ where }),
    ]);

    // RA-6686 — Per-client report stats via aggregation over ONLY this page's
    // client IDs, instead of fetching the full reports[] relation per client
    // (which was unbounded and grew with client tenure). Indexed by
    // @@index([clientId, createdAt]).
    //
    // RA-1204 — Open jobs are reports not in a terminal state. ReportStatus has
    // no CANCELLED value, so terminal = COMPLETED or ARCHIVED.
    const TERMINAL_REPORT_STATUSES = ["COMPLETED", "ARCHIVED"] as const;
    const clientIds = clients.map((c) => c.id);

    // Revenue is what was invoiced, never a report's draft estimate. Invoice
    // reach applies on top of the client's: a technician who owns a client must
    // not read a colleague's invoices through it.
    const invoiceReach = await resolveInvoiceReach(session);
    if (!invoiceReach.ok) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: invoiceReach.reason,
        status: invoiceReach.status,
      });
    }

    const [statsByClient, openByClient, invoicedByClient] = await Promise.all([
      clientIds.length
        ? prisma.report.groupBy({
            by: ["clientId"],
            where: { clientId: { in: clientIds } },
            _max: { createdAt: true },
            _count: { _all: true },
          })
        : [],
      clientIds.length
        ? prisma.report.groupBy({
            by: ["clientId"],
            where: {
              clientId: { in: clientIds },
              status: { notIn: [...TERMINAL_REPORT_STATUSES] },
            },
            _count: { _all: true },
          })
        : [],
      clientIds.length
        ? prisma.invoice.groupBy({
            by: ["clientId"],
            where: {
              ...invoiceReach.data,
              clientId: { in: clientIds },
              status: { notIn: [...EXCLUDED_FROM_REVENUE] },
            },
            _sum: { totalIncGST: true },
          })
        : [],
    ]);

    const statsMap = new Map(statsByClient.map((s) => [s.clientId, s]));
    const invoicedMap = new Map(
      invoicedByClient.map((s) => [s.clientId, s._sum.totalIncGST ?? 0]),
    );
    const openMap = new Map(
      openByClient.map((s) => [s.clientId, s._count._all]),
    );

    const clientsWithStats = clients.map((client) => {
      const s = statsMap.get(client.id);
      const lastReportAt = s?._max.createdAt ?? null;
      return {
        ...client,
        totalRevenue: (invoicedMap.get(client.id) ?? 0) / 100,
        lastJob: lastReportAt
          ? new Date(lastReportAt).toLocaleDateString()
          : "Never",
        lastReportAt: lastReportAt ? lastReportAt.toISOString() : null,
        openJobCount: openMap.get(client.id) ?? 0,
        reportsCount: s?._count._all ?? 0,
      };
    });

    return NextResponse.json({
      // RA-8494: a client's invoiced revenue is money.
      clients: await moneySafe(session, clientsWithStats),
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    return fromException(request, error, { stage: "list" });
  }
}

export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }
  const userId = session.user.id;

  // RA-1266: layered with the existing email-uniqueness check — catches
  // retries that haven't finished the first create yet (where the unique
  // index wouldn't have fired).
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
      const {
        name,
        email: typedEmail,
        phone,
        address,
        company,
        contactPerson,
        notes,
        status,
      } = body;

      const email = typeof typedEmail === "string" ? typedEmail.trim() : typedEmail;

      if (!name || !email) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Name and email are required",
          status: 400,
        });
      }

      if (typeof email !== "string" || email.length > 320 || sanitizeForPostgresText(email) !== email) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Enter a valid email address",
          status: 400,
          fields: { email: "Enter a valid email address" },
        });
      }

      const notesResult = validateClientNotes(notes);
      if (!notesResult.ok) {
        return apiError(request, {
          code: "VALIDATION",
          message: notesResult.message,
          status: 400,
          fields: { notes: notesResult.message },
        });
      }

      // RA-8535: matched without case, as matchClientForReport and the Zoho
      // mirror already do, so the same person cannot be added twice under a
      // different capitalisation. The email is stored as typed.
      const client = await prisma.$transaction(async (tx) => {
        await lockClientWrites(tx, userId);
        const existingClient = await tx.client.findFirst({
          where: {
            userId,
            email: { equals: email, mode: "insensitive" },
          },
          select: { id: true },
        });
        if (existingClient || (await clientsHoldingEmail(tx, userId, email)).length > 0) return null;
        return tx.client.create({
          data: {
            name,
            email,
            phone,
            address,
            company,
            contactPerson,
            notes: notesResult.value,
            status: status || "ACTIVE",
            userId,
          },
          include: {
            _count: {
              select: { reports: true },
            },
          },
        });
      });

      if (!client) {
        return apiError(request, {
          code: "CONFLICT",
          message: "Client with this email already exists",
          status: 400,
        });
      }

      scheduleZohoCustomerPush(userId, {
        id: client.id,
        name: client.name,
        email: client.email,
        phone: client.phone,
        address: client.address,
        company: client.company,
      });

      return NextResponse.json({
        ...client,
        totalRevenue: 0,
        lastJob: "Never",
        reportsCount: 0,
      });
    } catch (error) {
      return fromException(request, error, { stage: "create" });
    }
  });
}
