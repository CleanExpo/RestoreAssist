/**
 * Gap 3 (17/12/2026) — consumables used and receipts on a job, and the draft
 * invoice lines they suggest.
 *
 * The business's consumables list is NOT a new rate store: it is the
 * "consumables" category of OrganizationPricingConfig.customFields, the same
 * JSON the pricing settings already edit ({ name, value } with value in
 * dollars). Usage rows snapshot the name and rate at the time of use.
 *
 * Nothing here bills anyone. `suggestJobItemLines` turns unbilled usage and
 * receipts into draft lines; the user picks which to add to a draft invoice.
 * Receipts are passed through at cost. Pure: no database, no clock.
 */
import { dollarsToCents, lineAmountsCents } from "@/lib/invoices/calc";
import { roundingLines } from "@/lib/invoices/rounding-line";

export const CONSUMABLES_CATEGORY = "consumables";
export const CONSUMABLE_LINE_CATEGORY = "Consumables";
// A purchase re-charged at cost is part of the restorer's own taxable supply,
// so it bills as Materials (OUTPUT), not as an agent's disbursement.
export const RECEIPT_LINE_CATEGORY = "Materials";

export const NAME_MAX = 200;
export const DESCRIPTION_MAX = 300;
export const QUANTITY_MAX = 100_000;
export const AMOUNT_MAX_CENTS = 10_000_000; // $100,000 on one receipt

export interface ConsumableListItem {
  name: string;
  rateCents: number;
}

/** The business's consumables list, from the pricing config's customFields JSON. */
export function parseConsumablesList(customFieldsJson: string | null | undefined): ConsumableListItem[] {
  if (!customFieldsJson) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(customFieldsJson);
  } catch {
    return [];
  }
  const raw = (parsed as Record<string, unknown> | null)?.[CONSUMABLES_CATEGORY];
  if (!Array.isArray(raw)) return [];
  const out: ConsumableListItem[] = [];
  for (const f of raw) {
    const name = typeof f?.name === "string" ? f.name.trim() : "";
    const value = Number(f?.value);
    if (!name || !Number.isFinite(value) || value < 0) continue;
    out.push({ name, rateCents: Math.round(value * 100) });
  }
  return out;
}

/** The listed rate for a consumable, matched by name (case and spacing ignored); null if unlisted. */
export function rateFor(list: ConsumableListItem[], name: string): number | null {
  const key = name.trim().toLowerCase().replace(/\s+/g, " ");
  const hit = list.find((i) => i.name.toLowerCase().replace(/\s+/g, " ") === key);
  return hit ? hit.rateCents : null;
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; field: string; message: string };

export function parseUsageInput(body: unknown): ParseResult<{
  name: string;
  quantity: number;
  siteVisitId: string | null;
}> {
  const b = (body ?? {}) as Record<string, unknown>;
  const name = typeof b.name === "string" ? b.name.trim() : "";
  if (!name || name.length > NAME_MAX) {
    return { ok: false, field: "name", message: `Name the consumable (up to ${NAME_MAX} characters)` };
  }
  const quantity = Number(b.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0 || quantity > QUANTITY_MAX) {
    return { ok: false, field: "quantity", message: "Quantity must be above zero" };
  }
  const siteVisitId = typeof b.siteVisitId === "string" && b.siteVisitId ? b.siteVisitId : null;
  return { ok: true, value: { name, quantity, siteVisitId } };
}

export function parseReceiptInput(body: unknown): ParseResult<{
  description: string;
  supplier: string | null;
  amountCents: number;
  gstIncluded: boolean;
  photoId: string | null;
  siteVisitId: string | null;
}> {
  const b = (body ?? {}) as Record<string, unknown>;
  const description = typeof b.description === "string" ? b.description.trim() : "";
  if (!description || description.length > DESCRIPTION_MAX) {
    return { ok: false, field: "description", message: "Say what the receipt is for" };
  }
  const supplierRaw = typeof b.supplier === "string" ? b.supplier.trim() : "";
  if (supplierRaw.length > NAME_MAX) {
    return { ok: false, field: "supplier", message: `Supplier is up to ${NAME_MAX} characters` };
  }
  const dollars = Number(b.amount);
  const amountCents = Number.isFinite(dollars) ? dollarsToCents(dollars) : NaN;
  if (!Number.isFinite(dollars) || amountCents <= 0 || amountCents > AMOUNT_MAX_CENTS) {
    return { ok: false, field: "amount", message: "Enter the amount paid, above zero" };
  }
  return {
    ok: true,
    value: {
      description,
      supplier: supplierRaw || null,
      amountCents,
      gstIncluded: b.gstIncluded !== false,
      photoId: typeof b.photoId === "string" && b.photoId ? b.photoId : null,
      siteVisitId: typeof b.siteVisitId === "string" && b.siteVisitId ? b.siteVisitId : null,
    },
  };
}

export interface UsageRow {
  id: string;
  name: string;
  quantity: number;
  unitRateCents: number | null;
  billedInvoiceId: string | null;
}

export interface ReceiptRow {
  id: string;
  description: string;
  supplier: string | null;
  amountCents: number;
  gstIncluded: boolean;
  billedInvoiceId: string | null;
}

export interface SuggestedLine {
  sourceKind: "consumable" | "receipt";
  sourceId: string;
  description: string;
  category: string;
  quantity: number;
  /** Ex GST, cents. */
  unitPrice: number;
  gstRate: number;
  subtotal: number;
  gstAmount: number;
  total: number;
  isPassThrough: boolean;
}

/**
 * Draft lines for everything not yet billed. A consumable with no listed rate
 * is returned in `unpriced` instead, never guessed. A receipt is passed through
 * at cost: with GST included, its lines total exactly what was paid.
 */
export function suggestJobItemLines(input: {
  usages: UsageRow[];
  receipts: ReceiptRow[];
  gstRatePercent: number;
}): { lines: SuggestedLine[]; unpriced: UsageRow[] } {
  const { gstRatePercent } = input;
  const lines: SuggestedLine[] = [];
  const unpriced: UsageRow[] = [];

  for (const u of input.usages) {
    if (u.billedInvoiceId) continue;
    if (u.unitRateCents === null) {
      unpriced.push(u);
      continue;
    }
    lines.push({
      sourceKind: "consumable",
      sourceId: u.id,
      description: u.name,
      category: CONSUMABLE_LINE_CATEGORY,
      quantity: u.quantity,
      unitPrice: u.unitRateCents,
      gstRate: gstRatePercent,
      ...lineAmountsCents(u.quantity, u.unitRateCents, gstRatePercent),
      isPassThrough: false,
    });
  }

  for (const r of input.receipts) {
    if (r.billedInvoiceId) continue;
    const description = r.supplier ? `${r.description} (${r.supplier})` : r.description;
    const parts = r.gstIncluded
      ? roundingLines(r.amountCents, gstRatePercent)
      : [{ unitPrice: r.amountCents, gstRate: 0, ...lineAmountsCents(1, r.amountCents, 0) }];
    parts.forEach((p, i) => {
      lines.push({
        sourceKind: "receipt",
        sourceId: r.id,
        description: i === 0 ? `${description}, at cost` : `${description}, rounding`,
        category: RECEIPT_LINE_CATEGORY,
        quantity: 1,
        unitPrice: p.unitPrice,
        gstRate: p.gstRate,
        subtotal: p.subtotal,
        gstAmount: p.gstAmount,
        total: p.total,
        isPassThrough: true,
      });
    });
  }

  return { lines, unpriced };
}

type SourceKind = "consumable" | "receipt";
interface SourcedLine {
  jobItemSourceKind: string | null;
  jobItemSourceId: string | null;
}

/**
 * Gap 3 follow-up: an invoice edit replaces every line. Keep a line's link to
 * its job consumable or receipt only when that link was already on this
 * invoice (a client can't attach someone else's item), and list the items
 * whose lines were all removed so they go back to unbilled. Items with no
 * linked line before the edit (billed before links existed) are left alone,
 * so nothing is released by accident and nothing can be billed twice.
 */
export function reconcileJobItemSources<L extends SourcedLine>(
  previous: SourcedLine[],
  incoming: L[],
): { keptLines: L[]; release: { consumableIds: string[]; receiptIds: string[] } } {
  const key = (k: string | null, id: string | null) => (k && id ? `${k}:${id}` : null);
  const allowed = new Set(
    previous.map((l) => key(l.jobItemSourceKind, l.jobItemSourceId)).filter((k): k is string => !!k),
  );
  const kept = new Set<string>();
  const keptLines = incoming.map((l) => {
    const k = key(l.jobItemSourceKind, l.jobItemSourceId);
    if (k && allowed.has(k)) {
      kept.add(k);
      return l;
    }
    return { ...l, jobItemSourceKind: null, jobItemSourceId: null };
  });
  const consumableIds: string[] = [];
  const receiptIds: string[] = [];
  for (const k of allowed) {
    if (kept.has(k)) continue;
    // Split on the first ":" only; an id may itself contain ":".
    const cut = k.indexOf(":");
    const kind = k.slice(0, cut) as SourceKind;
    const id = k.slice(cut + 1);
    if (kind === "consumable") consumableIds.push(id);
    else if (kind === "receipt") receiptIds.push(id);
  }
  return { keptLines, release: { consumableIds, receiptIds } };
}
