/**
 * Xero NIR Sync Module
 *
 * Translates a completed NIR into a Xero invoice.
 * - NIR scope items → Xero line items (quantity, unit price, AU GST)
 * - NIR client → Xero Contact (create or match by name/email/ABN)
 * - NIR report reference → Xero invoice reference field
 * - Line item category → Xero account code via account-code-resolver (RA-869)
 */

import { prisma } from "@/lib/prisma";
import { updateXeroBinding } from "@/lib/services/xero/binding";
import { getValidXeroCredentials } from "@/lib/services/xero/credentials";
import {
  resolveAccountCodes,
  resolveAccountCodeForItemType,
} from "./account-code-resolver";
import { isKnownItemType } from "@/lib/progress/integrations/xero-category";
import { confirming, createFailed, noted } from "../nir-delivery";
import type { Connection } from "../nir-connection";
import { customerFor, forgetCustomer, rememberCustomer, SAME_NAME_LIMIT, type Customer } from "../nir-customer";
import { getGSTTreatment } from "../../gst-treatment-rules";
import { getGstTreatment, type Country } from "@/lib/gst-rules";

/**
 * RA-870: Format an 11-digit ABN to Xero TaxNumber format (XX XXX XXX XXX).
 * Returns null if the input is not a valid 11-digit ABN.
 * Inlined from xero.ts to avoid Turbopack circular import resolution
 * (xero.ts → xero/token-manager.ts → xero/nir-sync.ts → xero.ts).
 */
function formatABN(abn: string | null | undefined): string | null {
  if (!abn) return null;
  const digits = abn.replace(/\D/g, "");
  if (digits.length !== 11) return null;
  return `${digits.slice(0, 2)} ${digits.slice(2, 5)} ${digits.slice(5, 8)} ${digits.slice(8, 11)}`;
}

export interface NIRScopeItem {
  description: string;
  category: string;
  quantity: number;
  unit: string;
  unitPriceExGST: number; // cents
  gstRate: number; // 0 or 10
  subtotalExGST: number; // cents
  iicrcRef?: string;
  /**
   * RA-854: Scope-generator itemType (e.g. "mobilisation", "clearance_testing").
   * When present, drives fine-grained XeroCategory routing via the GST matrix.
   * When absent or unknown, falls back to the legacy coarse-category routing.
   */
  itemType?: string;
}

// RA-855: Resolve account code from env var for a given damage type.
// Applies as fallback when no category-level mapping is found.
// Env vars: XERO_ACCOUNT_WATER, XERO_ACCOUNT_FIRE, XERO_ACCOUNT_MOULD,
//           XERO_ACCOUNT_STORM, XERO_ACCOUNT_BIOHAZARD, XERO_ACCOUNT_CONTENTS,
//           XERO_ACCOUNT_GENERAL
function getDamageTypeAccountCode(damageType: string): string {
  // Literal reads so each account code is a named env var. GENERAL is part
  // of the NIR damage-type union. Anything outside this set keeps the
  // previous fallback of "200".
  const codes: Record<string, string | undefined> = {
    WATER: process.env.XERO_ACCOUNT_WATER,
    FIRE: process.env.XERO_ACCOUNT_FIRE,
    MOULD: process.env.XERO_ACCOUNT_MOULD,
    STORM: process.env.XERO_ACCOUNT_STORM,
    BIOHAZARD: process.env.XERO_ACCOUNT_BIOHAZARD,
    CONTENTS: process.env.XERO_ACCOUNT_CONTENTS,
    GENERAL: process.env.XERO_ACCOUNT_GENERAL,
  };
  const key = damageType.toUpperCase();
  return (Object.hasOwn(codes, key) ? codes[key] : undefined) ?? "200";
}

export interface NIRJobPayload {
  reportId: string;
  country: Country;
  currency: "AUD" | "NZD";
  /** The client's own record, which keeps the customer they were given. */
  clientId?: string;
  clientName: string;
  clientEmail?: string;
  clientPhone?: string;
  clientAddress?: string;
  clientABN?: string; // RA-870: ABN → Xero Contact.TaxNumber for ATO reporting
  propertyAddress: string;
  propertyState?: string; // RA-855: Australian state for the Xero tracking category; left out when it isn't known
  reportNumber: string;
  damageType:
    | "WATER"
    | "FIRE"
    | "MOULD"
    | "STORM"
    | "BIOHAZARD"
    | "CONTENTS"
    | "GENERAL";
  waterCategory?: "1" | "2" | "3";
  waterClass?: "1" | "2" | "3" | "4";
  scopeItems: NIRScopeItem[];
  /**
   * RA-7736: job-level contingency, ex-GST, in cents. Since RA-7708 it is one
   * CostEstimate row with no scope item, so it is not in `scopeItems`; every
   * accounting sync exports it as its own taxable line.
   */
  contingencyExGST?: number;
  /** False before there is a cost estimate: there is nothing to invoice yet. */
  priced: boolean;
  /** How far the job is. "work" is under way or being billed, "finished" is closed. */
  stage: "estimate" | "work" | "finished";
  /** When it was finished, if that is known. */
  finishedAt?: Date;
  totalExGST: number; // cents
  gstAmount: number; // cents
  totalIncGST: number; // cents
  inspectionDate: Date;
  reportDate: Date;
  technician?: string;
  insuranceClaim?: string;
  notes?: string;
}

function formatDate(d: Date): string {
  return d.toISOString().split("T")[0];
}
function cents(c: number): number {
  return Math.round(c) / 100;
}

/** The contacts with exactly this name. */
async function contactsNamed(name: string, headers: Record<string, string>): Promise<Customer[]> {
  const where = `Name=="${name.replace(/["\\]/g, "\\$&")}"`;
  const res = await fetch(
    `https://api.xero.com/api.xro/2.0/Contacts?where=${encodeURIComponent(where)}&page=1&pageSize=${SAME_NAME_LIMIT}`,
    { headers },
  );
  if (!res.ok) throw new Error(`Xero couldn't be asked for the customer (${res.status}), so nothing was sent.`);
  const { Contacts = [] } = (await res.json()) as {
    Contacts?: Array<{
      ContactID: string;
      EmailAddress?: string;
      Phones?: Array<{ PhoneAreaCode?: string; PhoneNumber?: string }>;
    }>;
  };
  return Contacts.map((contact) => ({
    id: contact.ContactID,
    emails: [contact.EmailAddress],
    phones: (contact.Phones ?? []).map((p) => `${p.PhoneAreaCode ?? ""}${p.PhoneNumber ?? ""}`),
  }));
}

export async function syncNIRJobToXero(
  integrationId: string,
  job: NIRJobPayload,
  connection: Connection,
): Promise<{
  xeroInvoiceId: string;
  xeroInvoiceNumber: string;
  status: string;
}> {
  const { accessToken, company: tenantId, binding } = connection;
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "Xero-tenant-id": tenantId,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  const books = { integrationId, company: tenantId, name: "Xero" };
  const customer = await customerFor(job, books, () => contactsNamed(job.clientName, headers));
  // RA-869: Per-category account code routing (cached per integration, 5-min TTL).
  // Supports client-configured mappings in XeroAccountCodeMapping; falls back to
  // built-in defaults for canonical categories (LABOUR/EQUIPMENT/MATERIALS/
  // SUBCONTRACTOR/PRELIMS/CONTENTS) and global default otherwise.
  const resolvedCodes = await resolveAccountCodes(
    integrationId,
    job.scopeItems.map((item, idx) => ({
      id: `scope-${idx}`,
      category: item.category,
    })),
  );

  // RA-854: Fine-grained XeroCategory routing — when the scope item carries
  // a known `itemType` (from the scope generators), classify via the GST
  // matrix and override the coarse resolver's result. Items without a known
  // itemType retain their RA-869 coarse-category routing.
  const itemTypeResolutions = await Promise.all(
    job.scopeItems.map(async (item, idx) => {
      if (!item.itemType || !isKnownItemType(item.itemType)) {
        return null;
      }
      const resolved = await resolveAccountCodeForItemType({
        integrationId,
        itemType: item.itemType,
        legacyCategory: item.category,
      });
      return [`scope-${idx}`, resolved] as const;
    }),
  );
  for (const entry of itemTypeResolutions) {
    if (entry) resolvedCodes.set(entry[0], entry[1]);
  }

  const dueDate = new Date(job.reportDate);
  dueDate.setDate(dueDate.getDate() + 14);

  // RA-855: Damage-type account code fallback (STORM→203, BIOHAZARD→204, etc.)
  const damageAccountCode = getDamageTypeAccountCode(job.damageType);
  const jurisdiction = getGstTreatment(job.country);
  // RA-855: Tracking categories — Xero reports can filter by Damage Type + State
  const trackingCategories = [
    { Name: "Damage Type", Option: job.damageType },
    ...(job.propertyState ? [{ Name: "State", Option: job.propertyState }] : []),
  ];

  const lineItems = [
    ...job.scopeItems.map((item, idx) => {
      const resolved = resolvedCodes.get(`scope-${idx}`) ?? {
        accountCode: damageAccountCode,
        taxType: "OUTPUT",
      };
      // RA-875: ATO-correct GST treatment per category.
      // - OUTPUT treatments respect the resolver's taxType (allows country/override variants)
      // - EXEMPT / INPUT / NONE use the ATO treatment directly — category rule overrides
      const treatment = getGSTTreatment(item.category);
      const taxType =
        item.gstRate === 0
          ? "NONE"
          : treatment.taxType === "OUTPUT"
            ? jurisdiction.xeroTaxType
            : treatment.taxType;
      return {
        Description: item.iicrcRef
          ? `${item.description} (${item.category}) [${item.iicrcRef}]`
          : `${item.description} (${item.category})`,
        Quantity: item.quantity,
        UnitAmount: cents(item.unitPriceExGST),
        AccountCode: resolved.accountCode,
        TaxType: taxType,
        LineAmount: cents(item.subtotalExGST),
        TrackingCategories: trackingCategories,
      };
    }),
    // RA-7736: taxed at the jurisdiction rate, as on the invoice.
    ...(job.contingencyExGST && job.contingencyExGST > 0
      ? [
          {
            Description: "Contingency",
            Quantity: 1,
            UnitAmount: cents(job.contingencyExGST),
            AccountCode: damageAccountCode,
            TaxType: jurisdiction.xeroTaxType,
            LineAmount: cents(job.contingencyExGST),
            TrackingCategories: trackingCategories,
          },
        ]
      : []),
    ...(job.technician
      ? [
          {
            Description: `Technician: ${job.technician} | Inspection: ${formatDate(job.inspectionDate)}`,
            Quantity: 0,
            UnitAmount: 0,
            TaxType: "NONE",
            LineAmount: 0,
          },
        ]
      : []),
  ];

  const invoice = {
    Type: "ACCREC",
    // Only a new contact brings details. Those of one that is there are theirs.
    Contact: "id" in customer ? { ContactID: customer.id } : {
      Name: customer.createAs,
      ...(job.clientEmail && { EmailAddress: job.clientEmail }),
      ...(job.clientPhone && {
        Phones: [{ PhoneType: "DEFAULT", PhoneNumber: job.clientPhone }],
      }),
      // RA-870: Map client ABN to Xero TaxNumber for ATO reporting
      ...(formatABN(job.clientABN) && { TaxNumber: formatABN(job.clientABN) }),
    },
    Date: formatDate(job.reportDate),
    DueDate: formatDate(dueDate),
    InvoiceNumber: job.reportNumber,
    Reference: `NIR-${job.reportId}${job.insuranceClaim ? " | Claim: " + job.insuranceClaim : ""}`,
    Status: "DRAFT",
    LineItems: lineItems,
    CurrencyCode: job.currency,
  };

  const res = await confirming(() => fetch("https://api.xero.com/api.xro/2.0/Invoices", {
    // POST would change whichever invoice already has this number. PUT only
    // makes a new one, and is refused when the number is taken.
    method: "PUT",
    headers,
    body: JSON.stringify({ Invoices: [invoice] }),
  }));

  if (!res.ok) {
    const said = await res.text().catch(() => "");
    const message = /must be unique/i.test(said)
      ? `Xero already has an invoice numbered ${job.reportNumber}. Change its number there, or remove it, then send this job again.`
      : `Xero invoice request failed (${res.status})`;
    await noted(() => forgetCustomer(job.clientId, books, said));
    if (binding) await noted(() => updateXeroBinding(binding, { status: "ERROR", syncError: message }));
    await noted(() => prisma.integrationSyncLog.create({ select: { id: true }, data: {
      integrationId, syncType: "FULL", status: "FAILED", recordsProcessed: 0,
      recordsFailed: 1, errorMessage: message, completedAt: new Date(),
    } }));
    throw createFailed(res.status, message);
  }

  const created = await confirming(async () => {
    const data = await res.json();
    if (!data.Invoices?.[0]?.InvoiceID) throw new Error("Xero returned empty invoice response");
    return data.Invoices[0];
  });

  // The invoice is in Xero now. A note about it that can't be saved here
  // doesn't make it a failure.
  await noted(async () => {
    const contactId = "id" in customer ? customer.id : created.Contact?.ContactID;
    if (contactId) await rememberCustomer(job.clientId, books, contactId);
  });
  await confirming(async () => {
    if (binding) await updateXeroBinding(binding, { lastSyncAt: new Date(), syncError: null });
    await prisma.integrationSyncLog.create({ select: { id: true }, data: {
      integrationId, syncType: "FULL", status: "SUCCESS", recordsProcessed: 1,
      recordsFailed: 0, completedAt: new Date(),
    } });
  }).catch((error) => console.error("[XeroNirSync] sync not logged:", error));
  return {
    xeroInvoiceId: created.InvoiceID,
    xeroInvoiceNumber: created.InvoiceNumber,
    status: created.Status,
  };
}
