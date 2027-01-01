/**
 * QuickBooks Online NIR Sync Module
 *
 * Translates a completed NIR into a QBO invoice.
 * Realm-scoped. AU GST/EXEMPTINC tax codes.
 * Auto find-or-create Customer.
 */

import { beginExport } from "../export-session";
import { QuickBooksClient } from "./client";
import type { NIRJobPayload } from "../xero/nir-sync";
import { getGstTreatment } from "@/lib/gst-rules";

function formatDate(d: Date): string {
  return d.toISOString().split("T")[0];
}
function cents(c: number): number {
  return Math.round(c) / 100;
}

async function findOrCreateCustomer(
  accessToken: string,
  realmId: string,
  job: NIRJobPayload,
  stillConnected: () => Promise<void>,
): Promise<string> {
  const base = `https://quickbooks.api.intuit.com/v3/company/${realmId}`;
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  const q = encodeURIComponent(
    `SELECT * FROM Customer WHERE DisplayName = '${job.clientName.replace(/'/g, "''")}'  MAXRESULTS 1`,
  );
  const searchRes = await fetch(`${base}/query?query=${q}`, { headers });
  if (searchRes.ok) {
    const d = await searchRes.json();
    const existing = d?.QueryResponse?.Customer?.[0];
    if (existing?.Id) return existing.Id;
  }
  await stillConnected();
  const createRes = await fetch(`${base}/customer`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      DisplayName: job.clientName,
      ...(job.clientEmail && {
        PrimaryEmailAddr: { Address: job.clientEmail },
      }),
      ...(job.clientPhone && {
        PrimaryPhone: { FreeFormNumber: job.clientPhone },
      }),
    }),
  });
  if (!createRes.ok)
    throw new Error(`QBO customer create failed: ${createRes.statusText}`);
  const created = await createRes.json();
  return created.Customer.Id;
}

export async function syncNIRJobToQuickBooks(
  integrationId: string,
  job: NIRJobPayload,
  began?: string | null,
): Promise<{ qboInvoiceId: string; qboDocNumber: string; status: string }> {
  const session = await beginExport(
    integrationId,
    "QUICKBOOKS",
    "QuickBooks",
    (tokens) => new QuickBooksClient(integrationId, tokens.realmId ?? undefined),
    began,
  );
  // Read with the token, so the two are of one company.
  const { accessToken, realmId } = session.tokens;
  if (!realmId) throw new Error("QuickBooks realm ID missing. Re-connect.");

  const customerId = await findOrCreateCustomer(
    accessToken,
    realmId,
    job,
    session.stillConnected,
  );
  const base = `https://quickbooks.api.intuit.com/v3/company/${realmId}`;
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  const dueDate = new Date(job.reportDate);
  dueDate.setDate(dueDate.getDate() + 14);
  const jurisdiction = getGstTreatment(job.country);

  const invoice = {
    CustomerRef: { value: customerId, name: job.clientName },
    TxnDate: formatDate(job.reportDate),
    DueDate: formatDate(dueDate),
    DocNumber: job.reportNumber,
    PrivateNote: [
      `NIR: ${job.reportId}`,
      job.insuranceClaim ? `Claim: ${job.insuranceClaim}` : "",
      job.technician || "",
    ]
      .filter(Boolean)
      .join(" | "),
    Line: [
      ...job.scopeItems.map((item) => ({
        DetailType: "SalesItemLineDetail",
        Amount: cents(item.subtotalExGST),
        Description: item.iicrcRef
          ? `${item.description} — ${item.category} [${item.iicrcRef}]`
          : `${item.description} — ${item.category}`,
        SalesItemLineDetail: {
          Qty: item.quantity,
          UnitPrice: cents(item.unitPriceExGST),
          TaxCodeRef: {
            value:
              item.gstRate === 0 ? "EXEMPTINC" : jurisdiction.qboTaxRateName,
          },
        },
      })),
      // RA-7736: taxed at the jurisdiction rate, as on the invoice.
      ...(job.contingencyExGST && job.contingencyExGST > 0
        ? [
            {
              DetailType: "SalesItemLineDetail",
              Amount: cents(job.contingencyExGST),
              Description: "Contingency",
              SalesItemLineDetail: {
                Qty: 1,
                UnitPrice: cents(job.contingencyExGST),
                TaxCodeRef: { value: jurisdiction.qboTaxRateName },
              },
            },
          ]
        : []),
    ],
    CurrencyRef: { value: job.currency },
    GlobalTaxCalculation: "TaxExcluded",
  };

  await session.stillConnected();
  const res = await fetch(`${base}/invoice`, {
    method: "POST",
    headers,
    body: JSON.stringify(invoice),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    await session.failed(`QBO error: ${res.statusText}`);
    throw new Error(
      `QBO API error: ${res.statusText} — ${JSON.stringify(err)}`,
    );
  }

  const data = await res.json();
  await session.sent();
  return {
    qboInvoiceId: data.Invoice.Id,
    qboDocNumber: data.Invoice.DocNumber,
    status: data.Invoice.EmailStatus || "NeedToSend",
  };
}
