/**
 * RA-1460 — Client-facing Damage Report v1
 *
 * Canonical URL for the property owner to view their damage assessment.
 * Reader persona: property owner (not adjuster / not insurer).
 *
 * Auth modes:
 *   1. `?token=<insurerToken>` — HMAC-signed share link, 30-day TTL, no login required
 *   2. `getServerSession` — logged-in owner (contractor) who authored the report
 *
 * Secondary: PDF export via /api/reports/[id]/pdf (existing IICRC PDF route).
 */

import { ownRecords } from "@/lib/auth/own-records";
import { notFound } from "next/navigation";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { loadClientReportView } from "@/lib/portal/client-report-view";
import { verifyReportReaderToken } from "@/lib/report-share/access";
import { canSeeMoney, redactMoney } from "@/lib/auth/redact-money";
import { DamageReportView } from "@/components/reports/damage-report-view";

export const dynamic = "force-dynamic"; // token-based access shouldn't be cached

type PageProps = {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ token?: string }>;
};

export async function generateMetadata({ params }: PageProps) {
  const { id } = await params;
  return {
    title: `Damage Report · ${id.slice(0, 8)}`,
    robots: { index: false, follow: false },
  };
}

export default async function ReportViewPage({
  params,
  searchParams,
}: PageProps) {
  const { id } = await params;
  const { token } = await searchParams;

  let authorised = false;
  const session = await getServerSession(authOptions);
  // RA-8494: a signed-in caller who may not see money never receives the
  // price, on either path: the share link does not lift the rule for a
  // technician who opens it while signed in (founder ruling 22/11).
  const withholdPrice = Boolean(session?.user?.id) && !(await canSeeMoney(session));

  if (token) {
    const verified = await verifyReportReaderToken(token);
    if (verified?.reportId === id) authorised = true;
  }

  if (!authorised && session?.user?.id) {
    const owns = await prisma.report.findFirst({
      where: { id, ...(await ownRecords(session.user.id)) },
      select: { id: true },
    });
    if (owns) authorised = true;
  }

  if (!authorised) {
    // Do not disclose whether the report exists — render a generic 404.
    notFound();
  }

  // RA-8847: this is a client page, so only the client view reaches it. What a
  // component receives is sent to the browser whether or not it is drawn.
  const view = await loadClientReportView(id);

  if (!view) notFound();

  const report = {
    id: view.id,
    reportNumber: view.reportNumber,
    title: view.title,
    clientName: view.clientName,
    propertyAddress: view.propertyAddress,
    propertyPostcode: view.propertyPostcode,
    hazardType: view.hazardType,
    inspectionDate: view.inspectionDate,
    createdAt: view.createdAt,
    waterCategory: view.waterCategory,
    waterClass: view.waterClass,
    sourceOfWater: view.sourceOfWater,
    affectedArea: view.affectedArea,
    technicianName: view.technicianName,
    structureType: view.structureType,
    buildingAge: view.buildingAge,
    rooms: view.rooms,
    scopeItems: view.scopeItems,
    totalCost: view.totalCost,
    user: view.user,
    client: view.client,
  };

  // RA-8494: the whole record goes through the owner, never a hand-picked
  // field: the total is money.
  const shown = withholdPrice ? redactMoney(report) : report;
  return (
    <DamageReportView
      report={shown}
      priceWithheld={withholdPrice}
      shareToken={token}
    />
  );
}
