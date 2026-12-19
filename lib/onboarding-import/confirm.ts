/**
 * Checks the owner's reviewed rows before the confirm route saves them.
 *
 * Price lists in RestoreAssist hold prices before GST (lib/pricing/org-pricing.ts
 * "ex-GST"). A row the owner marks as GST-inclusive is converted with the
 * business's own GST rate from lib/gst-rules.ts (AU 10%, NZ 15%), never a
 * hard-coded figure. A row with no price, or GST left as "unknown", is refused
 * with its row number: the owner decides, the system doesn't guess.
 */
import type { GstTreatment } from "@/lib/gst-rules";
import { parseCostItemRate } from "@/lib/pricing/cost-item-rate-rule";
import type { ProposedGstTreatment, ProposedRequirement } from "./types";
import { readAmount } from "./money";
import { IMPORT_LIMITS, requirementFits, toCents } from "./proposal";

export interface ReviewedRow {
  include: boolean;
  code: string | null;
  description: string;
  unit: string;
  amount: number | null;
  gst: ProposedGstTreatment;
  category: string;
  /** Human-readable source reference kept on the saved line, e.g. "Rates!12" or "p.3". */
  sourceRef: string;
}

export interface CostItemDraft {
  code: string | null;
  description: string;
  unit: string;
  category: string;
  /** Before GST, rounded to the cent. */
  rate: number;
  gstTreatment: "exclusive" | "gst_free";
  sourceRef: string;
}

/** Never cuts. Anything too long is sent back to the owner (RA-9215). */
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

const FIELD_LIMITS = { description: 500, unit: 40, category: 80, code: 64, sourceRef: 200 } as const;

export function parseReviewedRows(raw: unknown): ReviewedRow[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > IMPORT_LIMITS.rows) return null;
  return raw.map((r) => {
    const o = (r && typeof r === "object" ? r : {}) as Record<string, unknown>;
    const amount = typeof o.amount === "string" ? readAmount(o.amount) : parseCostItemRate(o.amount);
    const gst = (["exclusive", "inclusive", "gst_free", "unknown"] as const).includes(o.gst as ProposedGstTreatment)
      ? (o.gst as ProposedGstTreatment)
      : "unknown";
    return {
      include: o.include !== false,
      code: text(o.code) || null,
      description: text(o.description),
      unit: text(o.unit),
      amount,
      gst,
      category: text(o.category) || "Uncategorised",
      sourceRef: text(o.sourceRef),
    };
  });
}

const REQUIREMENT_KINDS: ProposedRequirement["kind"][] = ["payment_terms", "evidence", "report", "other"];

/** Contract terms kept with the price list. Only a PDF has any. Null when one can't be kept whole. */
export function parseRequirements(raw: unknown): ProposedRequirement[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > IMPORT_LIMITS.requirements) return null;
  const terms = raw.map((r): ProposedRequirement => {
    const o = (r && typeof r === "object" ? r : {}) as Record<string, unknown>;
    const from = (o.source && typeof o.source === "object" ? o.source : {}) as Record<string, unknown>;
    return {
      kind: REQUIREMENT_KINDS.find((k) => k === o.kind) ?? "other",
      text: text(o.text),
      source: {
        kind: "pdf",
        page: Number.isInteger(from.page) ? (from.page as number) : null,
        quote: text(from.quote),
      },
    };
  });
  return terms.every((t) => t.text && requirementFits(t)) ? terms : null;
}

/** Price before GST, to the cent. */
export function toExGst(amount: number, gst: "exclusive" | "inclusive" | "gst_free", treatment: GstTreatment): number {
  if (gst === "inclusive") return toCents(amount / (1 + treatment.rate));
  return toCents(amount);
}

export function buildCostItemDrafts(
  rows: ReviewedRow[],
  treatment: GstTreatment,
): { drafts: CostItemDraft[]; errors: { row: number; reason: string }[] } {
  const drafts: CostItemDraft[] = [];
  const errors: { row: number; reason: string }[] = [];
  rows.forEach((r, i) => {
    const row = i + 1;
    if (!r.include) return;
    const long = (Object.keys(FIELD_LIMITS) as (keyof typeof FIELD_LIMITS)[]).find(
      (f) => (r[f] ?? "").length > FIELD_LIMITS[f],
    );
    if (long) {
      const name = long === "sourceRef" ? "source" : long;
      return void errors.push({ row, reason: `Shorten the ${name} to ${FIELD_LIMITS[long]} characters` });
    }
    if (!r.description) return void errors.push({ row, reason: "Add a description or untick the row" });
    if (!r.unit) return void errors.push({ row, reason: "Add a unit (each, hour, m², day…)" });
    if (r.amount === null) return void errors.push({ row, reason: "Enter the price in dollars, such as 1,234.50, or untick the row" });
    if (r.gst === "unknown") return void errors.push({ row, reason: "Choose whether the price includes GST" });
    drafts.push({
      code: r.code,
      description: r.description,
      unit: r.unit,
      category: r.category,
      rate: toExGst(r.amount, r.gst, treatment),
      gstTreatment: r.gst === "gst_free" ? "gst_free" : "exclusive",
      sourceRef: r.sourceRef,
    });
  });
  return { drafts, errors };
}
