/**
 * Loads one job's visits and hire units and prices them at the business's own
 * rates. Server only. Tenancy is the caller's job: pass a job and billing
 * account already resolved by resolveInvoiceableJob, and the caller must have
 * passed assertMoneyViewer.
 */
import "server-only";
import { prisma } from "@/lib/prisma";
import { resolveEffectivePricing } from "@/lib/pricing/effective-pricing";
import { isSupportedCountry } from "@/lib/locale/organization-locale";
import { OrganizationLocaleRequiredError } from "@/lib/gst/resolve-user-gst";
import { buildBillableSuggestions, type BillableSuggestions } from "./suggest";

/** Bounds on what one job's suggestions read. */
export const SUGGESTION_VISIT_LIMIT = 100;
export const SUGGESTION_UNIT_LIMIT = 500;

export async function loadBillableSuggestions(args: {
  inspectionId: string;
  billingUserId: string;
  asAt: Date;
}): Promise<BillableSuggestions> {
  const billing = await prisma.user.findUnique({
    where: { id: args.billingUserId },
    select: { organization: { select: { country: true, timezone: true } } },
  });
  const country = billing?.organization?.country;
  if (!isSupportedCountry(country)) throw new OrganizationLocaleRequiredError();
  const timeZone = billing?.organization?.timezone || "Australia/Sydney";

  const [visits, units, pricing] = await Promise.all([
    prisma.siteVisit.findMany({
      where: { inspectionId: args.inspectionId },
      orderBy: { visitNumber: "asc" },
      take: SUGGESTION_VISIT_LIMIT,
      select: { visitNumber: true, arrivedAt: true, departedAt: true },
    }),
    prisma.siteEquipmentUnit.findMany({
      where: { inspectionId: args.inspectionId },
      orderBy: [{ placedAt: "asc" }, { id: "asc" }],
      take: SUGGESTION_UNIT_LIMIT,
      select: { id: true, unitLabel: true, equipmentType: true, placedAt: true, removedAt: true },
    }),
    resolveEffectivePricing(prisma, args.billingUserId),
  ]);

  return buildBillableSuggestions({
    visits,
    units,
    pricing,
    country,
    timeZone,
    asAt: args.asAt,
  });
}
