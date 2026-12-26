import { ownRecords } from "@/lib/auth/own-records";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { withoutCachedEquipmentMoney } from "@/lib/reports/stored-equipment-pricing";
import { applyRateLimit } from "@/lib/rate-limiter";
import { apiError, fromException } from "@/lib/api-errors";
import { moneySafe } from "@/lib/auth/redact-money";
import { resolveExportScope } from "@/lib/account/export-scope";

const PROFILE_ONLY_NOTE = {
  profile:
    "This download has your profile only, because you have belonged to another business. Ask the owner of that business for job records.",
  unconfirmed:
    "This download has your profile only, because we could not confirm which business your job records belong to. Try again later, or ask the business owner for job records.",
};

/** The signed-in person's own details, without sensitive fields. */
function readProfile(userId: string) {
  return prisma.user.findUnique({
    where: { id: userId },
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
    },
  });
}

/** JSON the browser saves as `restoreassist-<name>-<date>.json`. */
function downloadJson(name: "export" | "profile", data: unknown) {
  const filename = `restoreassist-${name}-${new Date().toISOString().split("T")[0]}.json`;
  return new NextResponse(JSON.stringify(data, null, 2), {
    headers: {
      "Content-Type": "application/json",
      "Content-Disposition": `attachment; filename="${filename}"`,
    },
  });
}

/**
 * Export user data as JSON
 * Includes the profile and every report, client, inspection and estimate the
 * person created. Someone with any trace of another business gets the profile
 * only (RA-9291, see `lib/account/export-scope.ts`).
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
    if (scope !== "full") {
      const profile = await readProfile(session.user.id);
      if (!profile) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Account not found. Sign in again.",
          status: 404,
        });
      }
      return downloadJson("profile", {
        exportedAt: new Date().toISOString(),
        exportVersion: "1.0",
        scope: "profile",
        note: PROFILE_ONLY_NOTE[scope],
        user: profile,
      });
    }

    // Fetch all user data in parallel
    const own = await ownRecords(session.user.id);
    const [user, reports, clients, inspections, estimates] = await Promise.all([
      readProfile(session.user.id),
      prisma.report.findMany({
        where: own,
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
      prisma.client.findMany({
        where: own,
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
      prisma.inspection.findMany({
        where: own,
        take: 10000, // CLAUDE.md rule 4
        include: {
          affectedAreas: true,
          moistureReadings: true,
          environmentalData: true,
          photos: true,
        },
      }),
      prisma.estimate.findMany({
        where: own,
        take: 10000, // CLAUDE.md rule 4
        include: {
          lineItems: true,
        },
      }),
    ]);

    const exportData = {
      exportedAt: new Date().toISOString(),
      exportVersion: "1.0",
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

    // RA-8494: a technician's export carries their records without the business's prices.
    return downloadJson("export", await moneySafe(session, exportData));
  } catch (error) {
    return fromException(request, error, { stage: "export" });
  }
}
