/**
 * The business's rates as shown on an authority form, when the owner opts in
 * (Workspace.authorityFormIncludeRates, founder ruling 17/12/2026).
 *
 * The rates come from the organisation's own pricing (OrganizationPricingConfig,
 * the one rate store). A snapshot is stored on the form instance when it is
 * issued, so the client signs against the rates they were shown even if the
 * business changes its pricing later. Only rates the business has set appear.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { formatMoney } from "@/lib/locale/format";

type Unit = "per hour" | "per day" | "each" | "per sqm" | "per bin";

/** Plain labels for the rates a client is most likely to ask about. */
const SHOWN: ReadonlyArray<{ field: string; label: string; unit: Unit }> = [
  { field: "callOutFee", label: "Call-out fee", unit: "each" },
  { field: "mobilisationFee", label: "Mobilisation", unit: "each" },
  { field: "administrationFee", label: "Administration", unit: "each" },
  { field: "masterQualifiedNormalHours", label: "Master technician", unit: "per hour" },
  { field: "qualifiedTechnicianNormalHours", label: "Qualified technician", unit: "per hour" },
  { field: "labourerNormalHours", label: "Labourer", unit: "per hour" },
  { field: "monitoringVisitDailyRate", label: "Monitoring visit", unit: "per day" },
  { field: "airMoverAxialDailyRate", label: "Air mover (axial)", unit: "per day" },
  { field: "airMoverCentrifugalDailyRate", label: "Air mover (centrifugal)", unit: "per day" },
  { field: "dehumidifierLGRDailyRate", label: "Dehumidifier (LGR)", unit: "per day" },
  { field: "dehumidifierDesiccantDailyRate", label: "Dehumidifier (desiccant)", unit: "per day" },
  { field: "afdUnitLargeDailyRate", label: "Air filtration unit", unit: "per day" },
  { field: "negativeAirMachineDailyRate", label: "Negative air machine", unit: "per day" },
  { field: "injectionDryingSystemDailyRate", label: "Injection drying system", unit: "per day" },
  { field: "extractionTruckMountedHourlyRate", label: "Water extraction (truck-mounted)", unit: "per hour" },
  { field: "extractionElectricHourlyRate", label: "Water extraction (electric)", unit: "per hour" },
  { field: "antimicrobialTreatmentRate", label: "Antimicrobial treatment", unit: "per sqm" },
  { field: "wasteDisposalPerBinRate", label: "Waste disposal", unit: "per bin" },
];

export interface RateRow {
  label: string;
  amount: string;
}

/** Build the rows from a pricing record; dollars in, formatted money out. */
export function rateRowsFromPricing(
  pricing: Record<string, unknown> | null | undefined,
  country: "AU" | "NZ",
): RateRow[] {
  if (!pricing) return [];
  const rows: RateRow[] = [];
  for (const { field, label, unit } of SHOWN) {
    const value = pricing[field];
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) continue;
    rows.push({
      label,
      amount: `${formatMoney(Math.round(value * 100), country)} ${unit}`,
    });
  }
  return rows;
}

/** The snapshot for a new form, or null when the business has no rates set. */
export async function buildRatesSummary(
  organizationId: string | null | undefined,
): Promise<Prisma.InputJsonValue | null> {
  if (!organizationId) return null;
  const [pricing, org] = await Promise.all([
    prisma.organizationPricingConfig.findUnique({ where: { organizationId } }),
    prisma.organization.findUnique({
      where: { id: organizationId },
      select: { country: true },
    }),
  ]);
  const country = org?.country === "NZ" ? "NZ" : "AU";
  const rows = rateRowsFromPricing(
    pricing as unknown as Record<string, unknown> | null,
    country,
  );
  return rows.length > 0 ? (rows as unknown as Prisma.InputJsonValue) : null;
}

/** Read a stored snapshot back, ignoring anything malformed. */
export function ratesFromSummary(summary: unknown): RateRow[] | null {
  if (!Array.isArray(summary)) return null;
  const rows = summary.filter(
    (r): r is RateRow =>
      !!r &&
      typeof (r as RateRow).label === "string" &&
      typeof (r as RateRow).amount === "string",
  );
  return rows.length > 0 ? rows : null;
}
