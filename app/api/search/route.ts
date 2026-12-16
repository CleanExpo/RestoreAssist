import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import {
  resolveClientReach,
  resolveInspectionReach,
  resolveReportReach,
} from "@/lib/auth/assert-tenancy";
import { prisma } from "@/lib/prisma";
import {
  MAX_SEARCH_LENGTH,
  escapeLike,
  parseSearchQuery,
  toPostgresTsquery,
} from "@/lib/search-utils";
import { applyRateLimit } from "@/lib/rate-limiter";
import { apiError, fromException } from "@/lib/api-errors";

export async function GET(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);

    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    // Rate limit: 60 searches per 15 minutes per user
    const rateLimited = await applyRateLimit(request, {
      maxRequests: 60,
      prefix: "search",
      key: session.user.id,
    });
    if (rateLimited) return rateLimited;

    const { searchParams } = new URL(request.url);
    const q = searchParams.get("q");
    const limit = Math.min(parseInt(searchParams.get("limit") || "20"), 100);

    if ((q || "").trim().length > MAX_SEARCH_LENGTH) {
      return apiError(request, {
        code: "VALIDATION",
        message: `Search is limited to ${MAX_SEARCH_LENGTH} characters.`,
        status: 400,
      });
    }

    // Parse and validate query
    const query = parseSearchQuery(q || "");
    if (!query) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Search query must be at least 2 characters",
        status: 400,
      });
    }

    const tsquery = toPostgresTsquery(query);

    // Search reports
    const reportLimit = Math.ceil(limit / 3);
    const reports = await prisma.$queryRaw<any[]>`
      SELECT
        id,
        "reportNumber",
        "clientName",
        "propertyAddress",
        "hazardType",
        status,
        "createdAt",
        ts_rank(search_vector, to_tsquery('english', ${tsquery})) as rank
      FROM "Report"
      WHERE
        "userId" = ${session.user.id}
        AND search_vector @@ to_tsquery('english', ${tsquery})
      ORDER BY rank DESC, "updatedAt" DESC
      LIMIT ${reportLimit}
    `;

    // Search clients
    const clientLimit = Math.ceil(limit / 3);
    const clients = await prisma.$queryRaw<any[]>`
      SELECT
        id,
        name,
        email,
        phone,
        company,
        "createdAt",
        ts_rank(search_vector, to_tsquery('english', ${tsquery})) as rank
      FROM "Client"
      WHERE
        "userId" = ${session.user.id}
        AND search_vector @@ to_tsquery('english', ${tsquery})
      ORDER BY rank DESC
      LIMIT ${clientLimit}
    `;

    // Search inspections
    const reach = await resolveInspectionReach(session);
    if (!reach.ok) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: reach.reason,
        status: reach.status,
      });
    }
    // A job may carry a bad link to another company's client or report, so
    // those names are matched only inside the caller's own reach.
    const [clientReach, reportReach] = await Promise.all([
      resolveClientReach(session),
      resolveReportReach(session),
    ]);
    const inspectionLimit = Math.ceil(limit / 3);
    // Every word must match somewhere on the job, so "queen st sam" still
    // finds a job by street plus technician. The raw text is kept for the exact
    // lookup because claim numbers such as CLM/123 carry punctuation.
    const rawQuery = (q || "").trim();
    const words = rawQuery.split(/\s+/).filter(Boolean);
    const fieldsMatching = (text: string) => {
      const match = { contains: escapeLike(text), mode: "insensitive" } as const;
      return {
        OR: [
          { inspectionNumber: match },
          { jobNumber: match },
          { claimNumber: match },
          { insuredName: match },
          { propertyAddress: match },
          { technicianName: match },
          ...(clientReach.ok
            ? [{ client: { is: { AND: [clientReach.data, { name: match }] } } }]
            : []),
          ...(reportReach.ok
            ? [{ report: { is: { AND: [reportReach.data, { clientName: match }] } } }]
            : []),
        ],
      };
    };
    // ILIKE with every wildcard escaped is a case-insensitive exact match.
    const exact = { equals: escapeLike(rawQuery), mode: "insensitive" } as const;
    const inspectionSelect = {
      id: true,
      inspectionNumber: true,
      jobNumber: true,
      claimNumber: true,
      propertyAddress: true,
      technicianName: true,
      status: true,
      createdAt: true,
    } as const;
    // Exact job, claim or inspection numbers come first so a newer partial
    // match can never push them out of the limited result list.
    const [exactMatches, partialMatches] = await Promise.all([
      prisma.inspection.findMany({
        where: {
          AND: [
            reach.data,
            {
              OR: [
                { jobNumber: exact },
                { claimNumber: exact },
                { inspectionNumber: exact },
              ],
            },
          ],
        },
        select: inspectionSelect,
        take: inspectionLimit,
      }),
      prisma.inspection.findMany({
        where: {
          AND: [
            reach.data,
            {
              OR: [
                fieldsMatching(rawQuery),
                { AND: words.map(fieldsMatching) },
              ],
            },
          ],
        },
        select: inspectionSelect,
        orderBy: { updatedAt: "desc" },
        take: inspectionLimit,
      }),
    ]);
    const exactIds = new Set(exactMatches.map((i) => i.id));
    const inspections = [
      ...exactMatches,
      ...partialMatches.filter((i) => !exactIds.has(i.id)),
    ].slice(0, inspectionLimit);

    const results = {
      query,
      results: {
        reports: reports.map((r) => ({
          id: r.id,
          type: "report" as const,
          title: r.reportNumber || r.clientName,
          description: `${r.propertyAddress} - ${r.hazardType}`,
          url: `/dashboard/reports/${r.id}`,
          rank: r.rank,
          metadata: {
            status: r.status,
            propertyAddress: r.propertyAddress,
            hazardType: r.hazardType,
          },
        })),
        clients: clients.map((c) => ({
          id: c.id,
          type: "client" as const,
          title: c.name,
          description: `${c.email}${c.phone ? ` - ${c.phone}` : ""}${c.company ? ` - ${c.company}` : ""}`,
          url: `/dashboard/clients/${c.id}`,
          rank: c.rank,
          metadata: {
            email: c.email,
            phone: c.phone,
            company: c.company,
          },
        })),
        inspections: inspections.map((i) => ({
          id: i.id,
          type: "inspection" as const,
          title: i.jobNumber ?? i.inspectionNumber,
          description: [
            i.jobNumber && i.inspectionNumber,
            i.claimNumber && `Claim ${i.claimNumber}`,
            i.propertyAddress,
            i.technicianName,
          ].filter(Boolean).join(" - "),
          url: `/dashboard/inspections/${i.id}`,
          rank: exactIds.has(i.id) ? 1 : 0.1,
          metadata: {
            jobNumber: i.jobNumber,
            claimNumber: i.claimNumber,
            status: i.status,
            propertyAddress: i.propertyAddress,
            technicianName: i.technicianName,
          },
        })),
      },
      totalCount: reports.length + clients.length + inspections.length,
    };

    return NextResponse.json(results);
  } catch (error) {
    return fromException(request, error, { stage: "search" });
  }
}
