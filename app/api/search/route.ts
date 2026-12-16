import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import {
  resolveClientReach,
  resolveInspectionReach,
  resolveReportFinancialReach,
  resolveReportReach,
} from "@/lib/auth/assert-tenancy";
import { moneySafe } from "@/lib/auth/redact-money";
import { prisma } from "@/lib/prisma";
import type { Prisma } from "@prisma/client";
import {
  MAX_SEARCH_LENGTH,
  escapeLike,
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
    // A negative "take" makes Prisma page backwards past the cap.
    const asked = parseInt(searchParams.get("limit") || "20", 10);
    const limit = asked > 0 ? Math.min(asked, 100) : 20;

    if ((q || "").trim().length > MAX_SEARCH_LENGTH) {
      return apiError(request, {
        code: "VALIDATION",
        message: `Search is limited to ${MAX_SEARCH_LENGTH} characters.`,
        status: 400,
      });
    }

    const rawQuery = (q || "").trim();
    if (rawQuery.length < 2) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Search query must be at least 2 characters",
        status: 400,
      });
    }

    // This replaces raw full-text SQL that named camelCase columns unquoted, so
    // PostgreSQL rejected it and the whole search failed. Typed text is matched
    // as written, because references and names must not be stemmed or dropped.
    // Every word must match somewhere on the record, so "queen st sam" still
    // finds a job by street plus technician.
    const words = rawQuery.split(/\s+/).filter(Boolean);
    const like = (text: string) =>
      ({ contains: escapeLike(text), mode: "insensitive" }) as const;

    // The shared reach, not a bare userId: it also drops records made for a
    // former employer. Linked names on jobs go through it too, because a job
    // may carry a bad link to another company's client or report.
    // Reports are listed under the rule their own page opens with, so nobody is
    // offered a result that answers "not found".
    const [clientReach, reportReach, openableReports] = await Promise.all([
      resolveClientReach(session),
      resolveReportReach(session),
      resolveReportFinancialReach(session),
    ]);
    const perType = Math.ceil(limit / 3);
    // ILIKE with every wildcard escaped is a case-insensitive exact match.
    // Exact matches are fetched first so newer partial ones cannot push them
    // out of the limited result list.
    const exact = { equals: escapeLike(rawQuery), mode: "insensitive" } as const;
    const exactFirst = async <T extends { id: string }, W>(
      find: (where: W) => Promise<T[]>,
      exactWhere: W,
      partialWhere: W,
    ) => {
      const [first, rest] = await Promise.all([find(exactWhere), find(partialWhere)]);
      const ids = new Set(first.map((row) => row.id));
      return [
        ...first.map((row) => ({ ...row, rank: 1 })),
        ...rest.filter((row) => !ids.has(row.id)).map((row) => ({ ...row, rank: 0.1 })),
      ].slice(0, perType);
    };
    const findReports = (where: Prisma.ReportWhereInput) =>
      prisma.report.findMany({
        where,
        select: {
          id: true,
          reportNumber: true,
          clientName: true,
          propertyAddress: true,
          hazardType: true,
          status: true,
        },
        orderBy: { updatedAt: "desc" },
        take: perType,
      });
    const findClients = (where: Prisma.ClientWhereInput) =>
      prisma.client.findMany({
        where,
        select: { id: true, name: true, email: true, phone: true, company: true },
        orderBy: { updatedAt: "desc" },
        take: perType,
      });
    const [reports, clients] = await Promise.all([
      openableReports.ok
        ? exactFirst(
            findReports,
            {
              AND: [
                openableReports.data,
                { OR: [{ reportNumber: exact }, { clientName: exact }] },
              ],
            },
            {
              AND: [
                openableReports.data,
                ...words.map((word) => ({
                  OR: [
                    { reportNumber: like(word) },
                    { clientName: like(word) },
                    { propertyAddress: like(word) },
                    { hazardType: like(word) },
                    { waterCategory: like(word) },
                    { description: like(word) },
                  ],
                })),
              ],
            },
          )
        : [],
      clientReach.ok
        ? exactFirst(
            findClients,
            {
              AND: [
                clientReach.data,
                { OR: [{ name: exact }, { email: exact }, { phone: exact }] },
              ],
            },
            {
              AND: [
                clientReach.data,
                ...words.map((word) => ({
                  OR: [
                    { name: like(word) },
                    { email: like(word) },
                    { phone: like(word) },
                    { company: like(word) },
                  ],
                })),
              ],
            },
          )
        : [],
    ]);

    // Search inspections
    const reach = await resolveInspectionReach(session);
    if (!reach.ok) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: reach.reason,
        status: reach.status,
      });
    }
    const fieldsMatching = (text: string) => {
      const match = like(text);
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
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        take: perType,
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
        take: perType,
      }),
    ]);
    const exactIds = new Set(exactMatches.map((i) => i.id));
    const inspections = [
      ...exactMatches,
      ...partialMatches.filter((i) => !exactIds.has(i.id)),
    ].slice(0, perType);

    const results = {
      query: rawQuery,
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

    // RA-8494: nothing selected here is money; this keeps it so.
    return NextResponse.json(await moneySafe(session, results));
  } catch (error) {
    return fromException(request, error, { stage: "search" });
  }
}
