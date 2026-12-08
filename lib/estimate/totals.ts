/**
 * RA-7650 — the one calculation of an estimate's totals. The estimate screen
 * shows what this returns and POST /api/estimates stores what this returns, so
 * a total sent in a request is never used. No server imports: the browser
 * loads this file too.
 */

type Figure = unknown;

export interface EstimateLineInput {
  code?: string | null;
  category?: string | null;
  description?: string | null;
  qty?: Figure;
  rate?: Figure;
  subtotal?: Figure;
  /** Only on a line generated from a scope; it has no database column. */
  equipmentData?: {
    type?: string | null;
    quantity?: Figure;
    duration?: Figure;
  } | null;
}

export interface EstimateRateTables {
  equipment?: Record<string, { day: Figure; week: Figure; month: Figure }>;
}

export interface EstimateCommercialParams {
  overheadsPercent?: Figure;
  profitPercent?: Figure;
  profitAppliedAfter?: Figure;
  contingencyPercent?: Figure;
  escalationPercent?: Figure;
  roundTo?: Figure;
}

export interface EstimateTotals {
  labourSubtotal: number;
  equipmentSubtotal: number;
  chemicalsSubtotal: number;
  subcontractorSubtotal: number;
  travelSubtotal: number;
  wasteSubtotal: number;
  overheads: number;
  profit: number;
  contingency: number;
  escalation: number;
  subtotalExGST: number;
  gst: number;
  totalIncGST: number;
}

type Bucket =
  "labour" | "equipment" | "chemicals" | "subcontractor" | "travel" | "waste";

function figure(value: Figure): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

const cents = (value: number) => Math.round(value * 100) / 100;

function equipmentCost(
  item: EstimateLineInput,
  rateTables: EstimateRateTables | null | undefined,
): number | null {
  const eq = item.equipmentData;
  if (!eq) return null;
  const key = eq.type?.toLowerCase().replace(/\s+/g, "") || "airMover";
  const rates = rateTables?.equipment?.[key] ?? rateTables?.equipment?.airMover;
  if (!rates) return null;

  const quantity = Number(eq.quantity);
  const duration = Number(eq.duration);
  let cost: number;
  if (duration <= 7) {
    cost = Number(rates.day) * quantity * duration;
  } else if (duration <= 30) {
    cost = Number(rates.week) * quantity * Math.ceil(duration / 7);
  } else {
    cost = Number(rates.month) * quantity * Math.ceil(duration / 30);
  }
  return Number.isFinite(cost) ? cost : null;
}

/**
 * What one line is worth. A line with no rate keeps the amount already on it:
 * that is how a saved equipment line, priced by day or week, comes back. An
 * editor that changes qty or rate must therefore pass `subtotal: 0`.
 */
export function estimateLineSubtotal(
  item: EstimateLineInput,
  rateTables: EstimateRateTables | null | undefined,
): number {
  const equipment = equipmentCost(item, rateTables);
  if (equipment !== null) return equipment;
  const rate = figure(item.rate);
  return rate !== 0 ? figure(item.qty) * rate : figure(item.subtotal);
}

const MINIMUM_CHARGE_CODE = "FORENSIC_MINIMUM_CHARGE_ADJUSTMENT";

/**
 * RA-9013: lines filled from the bio price list are placed by their code, not
 * guessed from their wording. The minimum charge top-up is held with materials,
 * so no markup is added to it; the screen shows it on its own row.
 */
const PRICE_LIST_BUCKETS = new Map<string, Bucket>([
  ["FORENSIC_CALL_OUT", "labour"],
  ["FORENSIC_LABOUR_WEEKDAY", "labour"],
  ["FORENSIC_LABOUR_SATURDAY", "labour"],
  ["FORENSIC_AFD_HIRE", "equipment"],
  ["FORENSIC_DEHUMIDIFIER_HIRE", "equipment"],
  ["FORENSIC_FOGGER", "equipment"],
  ["FORENSIC_OZONE", "equipment"],
  ["FORENSIC_CHEMICALS", "chemicals"],
  ["FORENSIC_MATERIALS", "chemicals"],
  ["FORENSIC_AFD_FILTER", "chemicals"],
  [MINIMUM_CHARGE_CODE, "chemicals"],
  ["FORENSIC_TIP_FEE", "waste"],
]);

/** The part of the materials subtotal that is the minimum charge top-up. */
export function minimumChargeSubtotal(
  lineItems: EstimateLineInput[],
  rateTables: EstimateRateTables | null | undefined,
): number {
  return cents(
    lineItems
      .filter((item) => item.code?.toUpperCase() === MINIMUM_CHARGE_CODE)
      .reduce((sum, item) => sum + estimateLineSubtotal(item, rateTables), 0),
  );
}

/**
 * Which total a line belongs to. Every line lands somewhere. A line nothing
 * else claims is materials, which carries no overheads, profit, contingency or
 * escalation, so it is charged at its own price.
 */
function bucketFor(item: EstimateLineInput): Bucket {
  const code = item.code?.toUpperCase() || "";
  const desc = item.description?.toLowerCase() || "";
  const category = item.category ?? "";
  const mentions = (...words: string[]) =>
    words.some((word) => desc.includes(word));

  const listed = PRICE_LIST_BUCKETS.get(code);
  if (listed) return listed;

  if (
    code.startsWith("LAB-") ||
    mentions("tech", "supervisor", "labourer", "admin") ||
    category === "Project Management/Admin"
  )
    return "labour";
  if (
    code.startsWith("EQ-") ||
    item.equipmentData ||
    mentions(
      "equipment",
      "dehumidifier",
      "air mover",
      "air scrubber",
      "moisture meter",
    )
  )
    return "equipment";
  if (
    code.startsWith("CHEM-") ||
    mentions(
      "chemical",
      "anti-microbial",
      "bio-decontamination",
      "mould remediation",
      "odor control",
    )
  )
    return "chemicals";
  if (
    category === "Specialist Services" ||
    mentions(
      "electrician",
      "plumber",
      "hygienist",
      "asbestos",
      "carpenter",
      "roofer",
      "subcontractor",
    )
  )
    return "subcontractor";
  if (
    category === "Travel & Logistics" ||
    mentions("travel", "parking", "tolls", "km")
  )
    return "travel";
  if (
    (category === "Demolition/Removal" && mentions("waste")) ||
    mentions("disposal", "tip fee")
  )
    return "waste";
  if (category === "Prelims & Site Setup" || category === "Labour")
    return "labour";
  if (category === "Restoration/Build-Back") return "subcontractor";
  if (category === "Equipment") return "equipment";
  return "chemicals";
}

/**
 * Totals for a set of lines. `gstRatePercent` comes from the business's
 * organisation (lib/gst-rules.ts), never from the lines or the markups.
 */
export function computeEstimateTotals<T extends EstimateLineInput>(
  lineItems: T[],
  rateTables: EstimateRateTables | null | undefined,
  commercialParams: EstimateCommercialParams | null | undefined,
  gstRatePercent: number,
): { lineItems: (T & { subtotal: number })[]; totals: EstimateTotals } {
  const sums: Record<Bucket, number> = {
    labour: 0,
    equipment: 0,
    chemicals: 0,
    subcontractor: 0,
    travel: 0,
    waste: 0,
  };
  const priced = lineItems.map((item) => {
    const subtotal = estimateLineSubtotal(item, rateTables);
    sums[bucketFor(item)] += subtotal;
    return { ...item, subtotal };
  });

  const params = commercialParams ?? {};
  const percent = (value: Figure) => figure(value) / 100;
  const markupBase = sums.labour + sums.equipment + sums.subcontractor;
  const overheads = markupBase * percent(params.overheadsPercent);
  const profit =
    (params.profitAppliedAfter ? markupBase + overheads : markupBase) *
    percent(params.profitPercent);
  const contingency =
    (sums.labour + sums.equipment) * percent(params.contingencyPercent);
  const escalation = markupBase * percent(params.escalationPercent);

  const subtotalExGST = cents(
    markupBase +
      sums.chemicals +
      sums.travel +
      sums.waste +
      overheads +
      profit +
      contingency +
      escalation,
  );
  const gst = cents(subtotalExGST * (gstRatePercent / 100));
  let totalIncGST = cents(subtotalExGST + gst);
  if (Number(params.roundTo) === 5) {
    totalIncGST = Math.round(totalIncGST / 5) * 5;
  }

  return {
    lineItems: priced,
    totals: {
      labourSubtotal: cents(sums.labour),
      equipmentSubtotal: cents(sums.equipment),
      chemicalsSubtotal: cents(sums.chemicals),
      subcontractorSubtotal: cents(sums.subcontractor),
      travelSubtotal: cents(sums.travel),
      wasteSubtotal: cents(sums.waste),
      overheads: cents(overheads),
      profit: cents(profit),
      contingency: cents(contingency),
      escalation: cents(escalation),
      subtotalExGST,
      gst,
      totalIncGST,
    },
  };
}
