/**
 * MYOB AccountRight NIR Sync Module
 *
 * Translates a completed NIR into a MYOB Service Sale.
 * Company-file-scoped. GST/FRE tax codes. 4-xxxx account routing.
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

function getAccountDisplayId(damageType: NIRJobPayload["damageType"]): string {
  switch (damageType) {
    case "WATER":
      return process.env.MYOB_ACCOUNT_WATER || "4-1100";
    case "FIRE":
      return process.env.MYOB_ACCOUNT_FIRE || "4-1200";
    case "MOULD":
      return process.env.MYOB_ACCOUNT_MOULD || "4-1300";
    default:
      return process.env.MYOB_ACCOUNT_WATER || "4-1100";
  }
}

interface MYOBContact {
  UID: string;
  Addresses?: Array<{ Email?: string; Phone1?: string; Phone2?: string; Phone3?: string }> | null;
}

/** The customers with exactly this name. */
async function customersNamed(name: string, url: string, headers: Record<string, string>): Promise<Customer[]> {
  const filter = encodeURIComponent(`CompanyName eq '${name.replace(/'/g, "''")}'`);
  const res = await fetch(`${url}/Contact/Customer?$filter=${filter}&$top=${SAME_NAME_LIMIT}`, { headers });
  if (!res.ok) throw new Error(`MYOB couldn't be asked for the customer (${res.status}), so nothing was sent.`);
  const { Items } = (await res.json()) as { Items?: MYOBContact[] };
  return (Items ?? []).map(({ UID, Addresses }) => ({
    id: UID,
    emails: (Addresses ?? []).map((a) => a.Email),
    phones: (Addresses ?? []).flatMap((a) => [a.Phone1, a.Phone2, a.Phone3]),
  }));
}

/** The id at the end of the address MYOB gives a new record. */
const newId = (res: Response) => (res.headers.get("Location") || "").split("/").pop() || null;

async function createCustomer(
  name: string,
  job: NIRJobPayload,
  url: string,
  headers: Record<string, string>,
): Promise<string> {
  const res = await fetch(`${url}/Contact/Customer`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      IsIndividual: false,
      CompanyName: name,
      IsActive: true,
      Addresses: [
        {
          Type: "Location",
          ...(job.clientEmail && { Email: job.clientEmail }),
          ...(job.clientPhone && { Phone1: job.clientPhone }),
        },
      ],
    }),
  });
  if (!res.ok) throw new Error(`MYOB customer create failed: ${res.statusText}`);
  const uid = newId(res);
  if (!uid) throw new Error("MYOB customer create: no UID in response");
  return uid;
}

export async function syncNIRJobToMYOB(
  integrationId: string,
  job: NIRJobPayload,
  { accessToken, company }: Connection,
): Promise<{ myobSaleId: string }> {
  const companyFileUrl = `https://api.myob.com/accountright/${company}`;
  const accountDisplayId = getAccountDisplayId(job.damageType);
  const jurisdiction = getGstTreatment(job.country);
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    "Content-Type": "application/json",
    "x-myobapi-version": "v2",
  };
  const books = { integrationId, company, name: "MYOB" };
  const customer = await customerFor(job, books, () => customersNamed(job.clientName, companyFileUrl, headers));
  const customerId =
    "id" in customer ? customer.id : await createCustomer(customer.createAs, job, companyFileUrl, headers);
  await noted(() => rememberCustomer(job.clientId, books, customerId));

  const sale = {
    Customer: { UID: customerId },
    Date: formatDate(job.reportDate),
    CustomerPurchaseOrderNumber: job.reportNumber,
    IsTaxInclusive: false,
    Lines: [
      ...job.scopeItems.map((item) => ({
        Type: "Transaction",
        Description: item.iicrcRef
          ? `${item.description} (${item.category}) [${item.iicrcRef}]`
          : `${item.description} (${item.category})`,
        Units: item.quantity,
        UnitPrice: cents(item.unitPriceExGST),
        DiscountPercent: 0,
        Total: cents(item.subtotalExGST),
        Account: { DisplayID: accountDisplayId },
        TaxCode: {
          Code: item.gstRate === 0 ? "FRE" : jurisdiction.myobTaxCode,
        },
      })),
      // RA-7736: taxed at the jurisdiction rate, as on the invoice.
      ...(job.contingencyExGST && job.contingencyExGST > 0
        ? [
            {
              Type: "Transaction",
              Description: "Contingency",
              Units: 1,
              UnitPrice: cents(job.contingencyExGST),
              DiscountPercent: 0,
              Total: cents(job.contingencyExGST),
              Account: { DisplayID: accountDisplayId },
              TaxCode: { Code: jurisdiction.myobTaxCode },
            },
          ]
        : []),
    ],
    InvoiceDeliveryStatus: "Print",
    Terms: {
      PaymentIsDue: "DaysAfterInvoiceDate",
      DiscountDate: 0,
      BalanceDueDate: 14,
    },
    Comment: [
      `NIR: ${job.reportId}`,
      job.insuranceClaim ? `Claim: ${job.insuranceClaim}` : "",
      job.propertyAddress,
    ]
      .filter(Boolean)
      .join(" | "),
  };

  const res = await confirming(() =>
    fetch(`${companyFileUrl}/Sale/Invoice/Service`, { method: "POST", headers, body: JSON.stringify(sale) }),
  );
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    await noted(() => forgetCustomer(job.clientId, books, JSON.stringify(err)));
    await noted(() => markIntegrationError(integrationId, `MYOB error: ${res.statusText}`, "MYOB"));
    throw createFailed(res.status, `MYOB API error: ${res.statusText} — ${JSON.stringify(err)}`);
  }

  const myobSaleId = await confirming(async () => {
    const id = newId(res);
    if (!id) throw new Error("MYOB took the sale but didn't say which it is.");
    return id;
  });
  await logSync(integrationId, "FULL", "SUCCESS", 1, 0, undefined, "MYOB").catch((error) =>
    console.error("[MYOB NIR] sync not logged:", error),
  );
  return { myobSaleId };
}
