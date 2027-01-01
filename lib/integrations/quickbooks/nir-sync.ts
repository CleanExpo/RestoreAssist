/**
 * QuickBooks Online NIR Sync Module
 *
 * Translates a completed NIR into a QBO invoice.
 * Realm-scoped. AU GST/EXEMPTINC tax codes.
 * Auto find-or-create Customer.
 */

import { markIntegrationError, logSync } from "../oauth-handler";
import { confirming, createFailed, noted } from "../nir-delivery";
import type { Connection } from "../nir-connection";
import { customerFor, forgetCustomer, rememberCustomer, SAME_NAME_LIMIT, type Customer } from "../nir-customer";
import type { NIRJobPayload } from "../xero/nir-sync";
import { getGstTreatment } from "@/lib/gst-rules";

function formatDate(d: Date): string {
  return d.toISOString().split("T")[0];
}
function cents(c: number): number {
  return Math.round(c) / 100;
}

interface QuickBooksCustomer {
  Id: string;
  PrimaryEmailAddr?: { Address?: string };
  PrimaryPhone?: { FreeFormNumber?: string };
  AlternatePhone?: { FreeFormNumber?: string };
  Mobile?: { FreeFormNumber?: string };
}

/** The customers with exactly this name. */
async function customersNamed(name: string, base: string, headers: Record<string, string>): Promise<Customer[]> {
  const q = encodeURIComponent(
    `SELECT * FROM Customer WHERE DisplayName = '${name.replace(/[\\']/g, "\\$&")}' MAXRESULTS ${SAME_NAME_LIMIT}`,
  );
  const res = await fetch(`${base}/query?query=${q}`, { headers });
  if (!res.ok) throw new Error(`QuickBooks couldn't be asked for the customer (${res.status}), so nothing was sent.`);
  const data = (await res.json()) as { QueryResponse?: { Customer?: QuickBooksCustomer[] } };
  return (data.QueryResponse?.Customer ?? []).map((c) => ({
    id: c.Id,
    emails: [c.PrimaryEmailAddr?.Address],
    phones: [c.PrimaryPhone, c.Mobile, c.AlternatePhone].map((p) => p?.FreeFormNumber),
  }));
}

async function createCustomer(
  name: string,
  job: NIRJobPayload,
  base: string,
  headers: Record<string, string>,
): Promise<string> {
  const res = await fetch(`${base}/customer`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      DisplayName: name,
      ...(job.clientEmail && {
        PrimaryEmailAddr: { Address: job.clientEmail },
      }),
      ...(job.clientPhone && {
        PrimaryPhone: { FreeFormNumber: job.clientPhone },
      }),
    }),
  });
  if (!res.ok) throw new Error(`QBO customer create failed: ${res.statusText}`);
  const id = (await res.json())?.Customer?.Id;
  if (!id) throw new Error("QBO customer create: no id in response");
  return id;
}

export async function syncNIRJobToQuickBooks(
  integrationId: string,
  job: NIRJobPayload,
  { accessToken, company }: Connection,
): Promise<{ qboInvoiceId: string; qboDocNumber: string; status: string }> {
  const base = `https://quickbooks.api.intuit.com/v3/company/${company}`;
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  const books = { integrationId, company, name: "QuickBooks" };
  const customer = await customerFor(job, books, () => customersNamed(job.clientName, base, headers));
  const customerId = "id" in customer ? customer.id : await createCustomer(customer.createAs, job, base, headers);
  await noted(() => rememberCustomer(job.clientId, books, customerId));
  const dueDate = new Date(job.reportDate);
  dueDate.setDate(dueDate.getDate() + 14);
  const jurisdiction = getGstTreatment(job.country);

  const invoice = {
    CustomerRef: { value: customerId },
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

  const res = await confirming(() =>
    fetch(`${base}/invoice`, { method: "POST", headers, body: JSON.stringify(invoice) }),
  );
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    await noted(() => forgetCustomer(job.clientId, books, JSON.stringify(err)));
    await noted(() => markIntegrationError(integrationId, `QBO error: ${res.statusText}`, "QUICKBOOKS"));
    throw createFailed(res.status, `QBO API error: ${res.statusText} — ${JSON.stringify(err)}`);
  }

  const created = await confirming(async () => {
    const { Id, DocNumber, EmailStatus } = (await res.json())?.Invoice ?? {};
    if (!Id) throw new Error("QuickBooks took the invoice but didn't say which it is.");
    return { qboInvoiceId: Id, qboDocNumber: DocNumber, status: EmailStatus || "NeedToSend" };
  });
  await logSync(integrationId, "FULL", "SUCCESS", 1, 0, undefined, "QUICKBOOKS").catch((error) =>
    console.error("[QuickBooks NIR] sync not logged:", error),
  );
  return created;
}
