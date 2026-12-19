import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { withoutCachedEquipmentMoney } from "@/lib/reports/stored-equipment-pricing";
import { applyRateLimit } from "@/lib/rate-limiter";
import { apiError, fromException } from "@/lib/api-errors";
import { moneySafe } from "@/lib/auth/redact-money";
import { exportRecordWhere, resolveExportScope } from "@/lib/account/export-scope";

/**
 * Export user data as JSON.
 *
 * Business records (reports, clients, inspections, estimates) are included only
 * for the business's owner, an ADMIN or a solo account; other members get their
 * profile, and a removed member gets only what they made outside their
 * membership window. See `lib/account/export-scope.ts`.
 */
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

    // Rate limit: 3 data exports per 15 minutes per IP
    const rateLimited = await applyRateLimit(request, {
      maxRequests: 3,
      prefix: "user-export",
    });
    if (rateLimited) return rateLimited;

    const scope = await resolveExportScope(session.user.id);
    const recordWhere = exportRecordWhere(session.user.id, scope);
    const none = Promise.resolve([] as never[]);

    // Fetch all user data in parallel
    const [user, reports, clients, inspections, estimates] = await Promise.all([
      prisma.user.findUnique({
        where: { id: session.user.id },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          businessName: true,
          businessAddress: true,
          businessABN: true,
          businessPhone: true,
          businessEmail: true,
          createdAt: true,
          // Exclude sensitive fields
        },
      }),
      recordWhere === null ? none : prisma.report.findMany({
        where: recordWhere,
        // RA-1333: capped at 1000 to prevent OOM on large accounts.
        // Nested lineItems removed — a full join on 10k reports × estimates
        // × lineItems can produce 100MB+ JSON and OOM the Vercel function.
        take: 1000,
        include: {
          client: {
            select: {
              id: true,
              name: true,
              email: true,
              phone: true,
              address: true,
            },
          },
          estimates: {
            select: {
              id: true,
              status: true,
              subtotalExGST: true,
              createdAt: true,
            },
          },
        },
        orderBy: { createdAt: "desc" },
      }),
      recordWhere === null ? none : prisma.client.findMany({
        where: recordWhere,
        take: 10000, // CLAUDE.md rule 4
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
          address: true,
          company: true,
          notes: true,
          status: true,
          createdAt: true,
        },
      }),
      recordWhere === null ? none : prisma.inspection.findMany({
        where: recordWhere,
        take: 10000, // CLAUDE.md rule 4
        include: {
          affectedAreas: true,
          moistureReadings: true,
          environmentalData: true,
          photos: true,
        },
      }),
      recordWhere === null ? none : prisma.estimate.findMany({
        where: recordWhere,
        take: 10000, // CLAUDE.md rule 4
        include: {
          lineItems: true,
        },
      }),
    ]);

    const exportData = {
      exportedAt: new Date().toISOString(),
      exportVersion: "1.0",
      scope: scope.kind,
      user: {
        ...user,
        // Remove password and sensitive data
      },
      // RA-8281 B1 round 13: stored equipment lines without their cached rate,
      // and no cached equipmentCostTotal (an export cannot reprice 1,000 rows).
      reports: reports.map((report) => withoutCachedEquipmentMoney(report)),
      clients,
      inspections,
      estimates,
      metadata: {
        totalReports: reports.length,
        totalClients: clients.length,
        totalInspections: inspections.length,
        totalEstimates: estimates.length,
      },
    };

    // Return as downloadable JSON
    const filename = `restoreassist-export-${new Date().toISOString().split("T")[0]}.json`;

    // RA-8494: a technician's export carries their records without the business's prices.
    const safeExport = await moneySafe(session, exportData);
    return new NextResponse(JSON.stringify(safeExport, null, 2), {
      headers: {
        "Content-Type": "application/json",
        "Content-Disposition": `attachment; filename="${filename}"`,
      },
    });
  } catch (error) {
    return fromException(request, error, { stage: "export" });
  }
}
