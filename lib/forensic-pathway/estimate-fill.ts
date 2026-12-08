/**
 * RA-8967 — puts the locked bio price list onto an estimate. Rates and rules
 * stay in invoice-lines.ts; this only reads the form, reshapes the builder's
 * lines and says when a filled estimate has since drifted from the rules.
 * Totals and GST stay with lib/estimate/totals.ts. Runs in the browser.
 */
import { getGstTreatment } from "@/lib/gst-rules";
import {
  estimateLineSubtotal,
  type EstimateCommercialParams,
  type EstimateLineInput,
  type EstimateRateTables,
} from "@/lib/estimate/totals";
import {
  FORENSIC_MINIMUM_CHARGE_CENTS,
  buildForensicInvoice,
  type ForensicInvoiceInput,
} from "@/lib/forensic-pathway/invoice-lines";

const PREFIX = "FORENSIC_";
const ADJUSTMENT_CODE = `${PREFIX}MINIMUM_CHARGE_ADJUSTMENT`;
const TIP_CODE = `${PREFIX}TIP_FEE`;

/** The list prices are the whole price: nothing is added on top or rounded. */
export const FORENSIC_ESTIMATE_PARAMS = {
  overheadsPercent: 0,
  profitPercent: 0,
  contingencyPercent: 0,
  escalationPercent: 0,
  roundTo: 0,
};

/** The estimate screen's own category names. */
const CATEGORY: Record<string, string> = {
  CALL_OUT: "Prelims & Site Setup",
  CHEMICALS: "Specialist Services",
  FOGGER: "Specialist Services",
  OZONE: "Specialist Services",
  AFD_HIRE: "Mitigation/Drying",
  AFD_FILTER: "Mitigation/Drying",
  DEHUMIDIFIER_HIRE: "Mitigation/Drying",
  MATERIALS: "Mitigation/Drying",
  LABOUR_WEEKDAY: "Mitigation/Drying",
  LABOUR_SATURDAY: "Mitigation/Drying",
  MINIMUM_CHARGE_ADJUSTMENT: "Project Management/Admin",
  TIP_FEE: "Demolition/Removal",
};

export interface ForensicFillForm {
  visits: { date: string; hours: string; callOutHours: string }[];
  chemicalsQty: string;
  foggerQty: string;
  ozoneQty: string;
  materialsQty: string;
  afdDays: string;
  afdFilterQty: string;
  dehumidifierDays: string;
  /** Dollars as paid, GST included. */
  tipFee: string;
}

function count(label: string, text: string): number {
  const value = text.trim();
  if (value === "") return 0;
  if (!/^\d+$/.test(value)) throw new Error(`${label} must be a whole number`);
  return Number(value);
}

function hours(label: string, text: string): number {
  const value = text.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(value)) {
    throw new Error(`${label} must be hours, for example 4 or 4.25`);
  }
  return Number(value);
}

/**
 * Staff type what the tip receipt shows, GST included. The GST comes out here,
 * at the Australian rate the list is priced in, because the estimate and the
 * invoice add GST to every line.
 */
function tipCentsExGst(text: string): number {
  const value = text.trim();
  if (value === "") return 0;
  if (!/^\d+(\.\d{1,2})?$/.test(value)) {
    throw new Error("Tip fee must be the dollars paid including GST, for example 160.00");
  }
  const paidCents = Math.round(Number(value) * 100);
  const { ratePercent } = getGstTreatment("AU");
  return Math.round((paidCents * 100) / (100 + ratePercent));
}

export function parseForensicFill(form: ForensicFillForm): ForensicInvoiceInput {
  if (form.visits.length === 0) throw new Error("Add at least one visit");
  return {
    visits: form.visits.map((visit, index) => {
      const label = `Visit ${index + 1}`;
      const day = new Date(`${visit.date}T00:00:00Z`).getUTCDay();
      return {
        date: visit.date,
        // A Sunday or a bad date goes through as "weekday" and is refused there.
        dayType: day === 6 ? ("saturday" as const) : ("weekday" as const),
        hoursWorked: hours(`${label} hours worked`, visit.hours),
        afterHoursCallOutHours:
          visit.callOutHours.trim() === ""
            ? 0
            : hours(`${label} after-hours call-out hours`, visit.callOutHours),
      };
    }),
    chemicalsQty: count("Chemicals", form.chemicalsQty),
    foggerQty: count("Fogger", form.foggerQty),
    ozoneQty: count("Ozone", form.ozoneQty),
    materialsQty: count("Materials", form.materialsQty),
    afdDays: count("Air filtration device days", form.afdDays),
    afdFilterQty: count("Air filtration device filters", form.afdFilterQty),
    dehumidifierDays: count("Dehumidifier days", form.dehumidifierDays),
    tipFeeCents: tipCentsExGst(form.tipFee),
  };
}

export function forensicEstimateLines(input: ForensicInvoiceInput) {
  return buildForensicInvoice(input).lines.map((line, index) => ({
    code: `${PREFIX}${line.code}`,
    category: CATEGORY[line.code],
    description: line.description,
    qty: line.quantity,
    unit: line.unit,
    rate: line.unitCents / 100,
    formula: "",
    subtotal: line.amountCents / 100,
    isScopeLinked: false,
    isEstimatorAdded: true,
    displayOrder: index,
  }));
}

/**
 * Lines stay editable, so the rules worked out at fill time can drift. The
 * screen says so; it never changes a price behind the user's back.
 */
export function forensicEstimateWarnings(
  lines: EstimateLineInput[],
  rateTables: EstimateRateTables | null | undefined,
  params: EstimateCommercialParams | null | undefined,
): string[] {
  if (!lines.some((line) => line.code?.startsWith(PREFIX))) return [];

  let charged = 0;
  let adjustment = 0;
  for (const line of lines) {
    const amount = Math.round(estimateLineSubtotal(line, rateTables) * 100);
    if (line.code === ADJUSTMENT_CODE) adjustment += amount;
    else if (line.code !== TIP_CODE) charged += amount;
  }

  const warnings: string[] = [];
  const total = charged + adjustment;
  if (total < FORENSIC_MINIMUM_CHARGE_CENTS) {
    warnings.push(
      "This estimate is below the $2,500 ex GST minimum charge (tip fee not counted). Fill it again or correct the lines.",
    );
  } else if (adjustment > 0 && total > FORENSIC_MINIMUM_CHARGE_CENTS) {
    warnings.push(
      "The minimum charge adjustment is now larger than needed. Reduce or remove it, or fill again.",
    );
  }
  const added = [
    params?.overheadsPercent,
    params?.profitPercent,
    params?.contingencyPercent,
    params?.escalationPercent,
  ].some((value) => Number(value) > 0);
  if (added || Number(params?.roundTo) === 5) {
    warnings.push(
      "A markup or rounding is switched on, so the totals no longer match the price list. Check the Inputs tab.",
    );
  }
  return warnings;
}
