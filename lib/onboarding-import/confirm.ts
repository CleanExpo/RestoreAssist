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
import { MAX_IMPORT_ROWS } from "./spreadsheet";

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

const text = (v: unknown, max: number) =>
  typeof v === "string" ? v.trim().slice(0, max) : "";

export function parseReviewedRows(raw: unknown): ReviewedRow[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_IMPORT_ROWS) return null;
  return raw.map((r) => {
    const o = (r && typeof r === "object" ? r : {}) as Record<string, unknown>;
    const amount = o.amount === null || o.amount === undefined || o.amount === "" ? null : parseCostItemRate(o.amount);
    const gst = (["exclusive", "inclusive", "gst_free", "unknown"] as const).includes(o.gst as ProposedGstTreatment)
      ? (o.gst as ProposedGstTreatment)
      : "unknown";
    return {
      include: o.include !== false,
      code: text(o.code, 64) || null,
      description: text(o.description, 500),
      unit: text(o.unit, 40),
      amount,
      gst,
      category: text(o.category, 80) || "Uncategorised",
      sourceRef: text(o.sourceRef, 200),
    };
  });
}

const REQUIREMENT_KINDS: ProposedRequirement["kind"][] = ["payment_terms", "evidence", "report", "other"];

/** Contract terms kept with the price list. Only a PDF has any. Anything without wording is left out. */
export function parseRequirements(raw: unknown): ProposedRequirement[] {
  return (Array.isArray(raw) ? raw : []).slice(0, 200).flatMap((r) => {
    const o = (r && typeof r === "object" ? r : {}) as Record<string, unknown>;
    const wording = text(o.text, 1_000);
    if (!wording) return [];
    const from = (o.source && typeof o.source === "object" ? o.source : {}) as Record<string, unknown>;
    return [
      {
        kind: REQUIREMENT_KINDS.find((k) => k === o.kind) ?? "other",
        text: wording,
        source: {
          kind: "pdf" as const,
          page: Number.isInteger(from.page) ? (from.page as number) : null,
          quote: text(from.quote, 1_000),
        },
      },
    ];
  });
}

/** Price before GST, to the cent. */
export function toExGst(amount: number, gst: "exclusive" | "inclusive" | "gst_free", treatment: GstTreatment): number {
  if (gst === "inclusive") return Math.round((amount / (1 + treatment.rate)) * 100) / 100;
  return Math.round(amount * 100) / 100;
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
    if (!r.description) return void errors.push({ row, reason: "Add a description or untick the row" });
    if (!r.unit) return void errors.push({ row, reason: "Add a unit (each, hour, m², day…)" });
    if (r.amount === null) return void errors.push({ row, reason: "Add the price or untick the row" });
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
