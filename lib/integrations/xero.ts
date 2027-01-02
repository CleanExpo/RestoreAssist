/**
 * Xero Integration Library
 *
 * Handles syncing invoices and other data to Xero accounting software.
 * Uses Xero API v2 with OAuth 2.0 authentication.
 */

import { Integration } from "@prisma/client";
import { getValidXeroAccessToken } from "@/lib/services/xero/credentials";
import { type Country, getGstTreatment } from "../gst-rules";
import { getGSTTreatment } from "../gst-treatment-rules";
import { invoiceAdjustmentLines } from "../invoices/adjustment-lines";
import { isOAuthIntegration } from "./identity";
import { numberTaken, SyncRefusedError, SyncUnknownError } from "./sync-error";
import { isValidXeroAccountCode } from "./xero/account-code-resolver";
import { XERO_REQUEST_TIMEOUT_MS } from "./xero/request-timeout";
import { getAppUrl } from "@/lib/app-url";

async function getInvoiceAccessToken(integration: Integration): Promise<string> {
  if (!isOAuthIntegration(integration, "XERO")) {
    throw new Error("Invalid Xero integration identity");
  }
  if (!integration.tenantId) {
    throw new Error("No tenant ID available for Xero");
  }
  // The supplied, owner-scoped integration ID stays authoritative. Stored token
  // columns are encrypted; only the credential service can decrypt/refresh them.
  const result = await getValidXeroAccessToken(integration.id, { expectedTenantId: integration.tenantId, expectedUserId: integration.userId, expectedWorkspaceId: integration.workspaceId });
  if (!result.ok) {
    throw new Error(`Xero credentials unavailable: ${result.reason}`, { cause: result.cause });
  }
  return result.data;
}

/**
 * The Xero tax type of a line, from the GST it was billed with. The category
 * only says why a line without GST has none; it never outvotes the saved rate.
 */
function xeroTaxType(
  line: { gstRate?: number | null; category?: string | null },
  gst: { xeroTaxType: string; country?: Country },
): string {
  if (line.gstRate !== 0) return gst.xeroTaxType;
  return gst.country === "AU" && getGSTTreatment(line.category).taxType === "EXEMPT"
    ? "EXEMPTOUTPUT"
    : "NONE";
}

/**
 * RA-855: what Xero's reports can be filtered by. Only what is known: a state
 * that was guessed would count the work in the wrong one.
 */
export function xeroTracking(work: {
  damageType?: string | null;
  propertyState?: string | null;
}): Array<{ Name: string; Option: string }> {
  return [
    { Name: "Damage Type", Option: work.damageType },
    { Name: "State", Option: work.propertyState },
  ].flatMap(({ Name, Option }) => (Option ? [{ Name, Option }] : []));
}

interface XeroInvoice {
  Url?: string;
  Type: "ACCREC"; // Accounts Receivable (customer invoice)
  Contact: {
    Name: string;
    EmailAddress?: string;
    Phones?: Array<{
      PhoneType: string;
      PhoneNumber: string;
    }>;
  };
  Date: string; // YYYY-MM-DD
  DueDate: string; // YYYY-MM-DD
  InvoiceNumber: string;
  Reference?: string;
  Status: "DRAFT" | "SUBMITTED" | "AUTHORISED";
  LineItems: Array<{
    Description: string;
    Quantity: number;
    UnitAmount: number; // Excluding tax
    AccountCode?: string;
    TaxType: string;
    TaxAmount?: number;
    LineAmount: number; // Excluding tax
    TrackingCategories?: Array<{ Name: string; Option: string }>;
  }>;
  CurrencyCode?: string;
}

interface XeroInvoiceResponse {
  Id: string;
  InvoiceID: string;
  InvoiceNumber: string;
  Status: string;
  Total: number;
  AmountDue: number;
  CurrencyCode?: string;
  DateString: string;
  DueDateString: string;
  HasErrors?: boolean;
  StatusAttributeString?: string;
  ValidationErrors?: { Message: string }[];
}

/**
 * Sync invoice to Xero.
 *
 * @param country - Required billing jurisdiction from Organization.country.
 */
export async function syncInvoiceToXero(
  invoice: any,
  integration: Integration,
  country: Country,
) {
  if (typeof invoice.userId === "string" && invoice.userId !== integration.userId ||
      Object.hasOwn(invoice, "workspaceId") && invoice.workspaceId !== integration.workspaceId) {
    throw new Error("Xero invoice and integration ownership do not match");
  }
  const gst = getGstTreatment(country);
  const accessToken = await getInvoiceAccessToken(integration);

  // Map invoice status to Xero status
  const xeroStatus = mapInvoiceStatusToXero(invoice.status);

  const adjustments = invoiceAdjustmentLines(invoice, gst.ratePercent, (line) =>
    xeroTaxType(line, gst),
  );

  const call = xeroCaller(accessToken, integration);
  // The one it is linked to, as it is in Xero now. One that isn't in this
  // organisation belongs to another that was connected before.
  const linkedId =
    invoice.externalInvoiceId &&
    (!invoice.externalSyncProvider ||
      String(invoice.externalSyncProvider).toUpperCase() === "XERO")
      ? String(invoice.externalInvoiceId)
      : null;
  let existing = linkedId ? await readXeroInvoice(call, linkedId) : null;
  // A try before got no answer. If it made one, it can have another number now.
  if (!existing && invoice.triedSince && invoice.id) {
    existing = await findMadeSince(call, invoice, new Date(invoice.triedSince));
  }
  if (existing) checkItIsOurs(existing, invoice);

  // Prepare Xero invoice payload
  const xeroInvoice: XeroInvoice = {
    Type: "ACCREC",
    Contact: {
      Name: invoice.customerName,
      ...(invoice.customerEmail && { EmailAddress: invoice.customerEmail }),
      ...(invoice.customerPhone && {
        Phones: [
          {
            PhoneType: "DEFAULT",
            PhoneNumber: invoice.customerPhone,
          },
        ],
      }),
      // RA-870: Map client ABN to Xero Contact TaxNumber for ATO reporting
      ...(formatABN(invoice.customerABN) && {
        TaxNumber: formatABN(invoice.customerABN),
      }),
    },
    Date: formatDateForXero(invoice.invoiceDate),
    DueDate: formatDateForXero(invoice.dueDate),
    // Ours can have been given another number there since.
    InvoiceNumber: existing?.InvoiceNumber ?? invoice.invoiceNumber,
    // One approved in Xero stays approved.
    Status: existing?.Status === "AUTHORISED" ? "AUTHORISED" : xeroStatus,
    // Opens this invoice from Xero. It is also how ours is told from another
    // with the same number.
    ...(invoice.id && { Url: `${getAppUrl()}${ourPath(invoice.id)}` }),
    LineItems: invoice.lineItems.map((item: any) => {
      const tracking = xeroTracking(invoice);
      return {
        Description:
          item.description + (item.category ? ` (${item.category})` : ""),
        Quantity: item.quantity,
        UnitAmount: (item.unitPrice / 100).toFixed(2),
        // The account chosen for this line. Without one, Xero uses its own.
        ...(item.xeroAccountCode &&
          isValidXeroAccountCode(item.xeroAccountCode) && {
            AccountCode: item.xeroAccountCode,
          }),
        TaxType: xeroTaxType(item, gst),
        // Given, so that Xero's own rounding can't make the total a cent out.
        ...(typeof item.gstAmount === "number" && { TaxAmount: item.gstAmount / 100 }),
        LineAmount: (item.subtotal / 100).toFixed(2),
        ...(tracking.length > 0 && { TrackingCategories: tracking }),
      };
    }),
    CurrencyCode: invoice.currency || gst.currency,
  };

  // Discount and shipping as lines. RA-870: a discount reduces the taxable
  // supply, so it carries the tax type of the lines it comes off. TaxAmount is
  // given, so rounding in Xero cannot move the total away from the invoice.
  for (const line of [
    ...adjustments.discount,
    ...(adjustments.shipping ? [adjustments.shipping] : []),
  ]) {
    xeroInvoice.LineItems.push({
      Description: line.description,
      Quantity: 1,
      UnitAmount: line.unitPrice / 100,
      TaxType: line.taxType ?? xeroTaxType(line, gst),
      TaxAmount: line.gstAmount / 100,
      LineAmount: line.subtotal / 100,
    });
  }

  // POST would change whichever invoice already has this number. PUT only makes
  // a new one, and is refused when the number is taken.
  let response = existing
    ? await call("POST", `Invoices/${existing.InvoiceID}`, {
        Invoices: [{ ...xeroInvoice, InvoiceID: existing.InvoiceID }],
      })
    : await call("PUT", "Invoices", { Invoices: [xeroInvoice] });

  if (!existing && (await saysNumberTaken(response))) {
    // Ours only when a try before made it and its answer was lost.
    existing = await findOurInvoice(call, invoice);
    if (!existing) throw numberTaken("Xero", invoice.invoiceNumber);
    checkItIsOurs(existing, invoice);
    response = await call("POST", `Invoices/${existing.InvoiceID}`, {
      Invoices: [
        {
          ...xeroInvoice,
          InvoiceID: existing.InvoiceID,
          ...(existing.Status === "AUTHORISED" && { Status: "AUTHORISED" }),
        },
      ],
    });
  }

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));

    // Xero limits what can change once there is money on an invoice. That is
    // about this invoice, not the connection.
    if (response.status === 400 && existing && (Number(existing.AmountPaid) > 0 || Number(existing.AmountCredited) > 0)) {
      throw new SyncRefusedError(
        "This invoice is in Xero with a payment or credit on it, and Xero did not take the change. Nothing was changed there. Compare the two, and change it in Xero if they differ.",
      );
    }

    // 400 Bad Request / 404 Not Found: payload or data problem — not recoverable by retry.
    // Queue will exhaust retries and set status FAILED; error message is the audit trail.
    if (response.status === 400 || response.status === 404) {
      const detail =
        (errorData?.ValidationErrors ?? errorData?.Elements?.[0]?.ValidationErrors)
          ?.map((e: { Message: string }) => e.Message)
          .join("; ") ??
        errorData?.Detail ??
        response.statusText;
      throw new Error(
        `Xero ${response.status} (non-recoverable): ${detail} — ${JSON.stringify(errorData)}`,
      );
    }

    // Xero may have saved it before it failed to say so.
    if (response.status >= 500) throw new SyncUnknownError("Xero");
    throw new Error(
      `Xero API error ${response.status}: ${response.statusText} — ${JSON.stringify(errorData)}`,
    );
  }

  const data = await response.json().catch(() => null);
  const answer = data?.Invoices?.[0] as XeroInvoiceResponse | undefined;
  // Xero can answer 200 and still have refused the invoice.
  if (answer?.HasErrors === true || answer?.StatusAttributeString === "ERROR") {
    const why = (answer.ValidationErrors ?? []).map(({ Message }) => Message).join("; ");
    throw new Error(`Xero did not take the invoice: ${why || "no reason given"}`);
  }
  // Accepted, without saying which invoice it is: the next try finds it.
  if (typeof answer?.InvoiceID !== "string" || !answer.InvoiceID.trim()) {
    throw new SyncUnknownError("Xero");
  }
  if (existing && !sameId(answer.InvoiceID, existing.InvoiceID)) {
    throw new Error(`Xero answered for invoice ${answer.InvoiceID}, not ${existing.InvoiceID}`);
  }

  return mapXeroInvoiceResponse(answer);
}

function mapXeroInvoiceResponse(answer: XeroInvoiceResponse) {
  return {
    invoiceId: answer.InvoiceID,
    invoiceNumber: answer.InvoiceNumber,
    status: answer.Status,
    total: answer.Total,
    amountDue: answer.AmountDue,
    balance: answer.AmountDue,
    currency: answer.CurrencyCode,
    provider: "xero",
    rawResponse: answer,
  };
}

type XeroCall = (
  method: "GET" | "PUT" | "POST",
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
) => Promise<Response>;

/** One organisation's Xero. A write that gets no answer may still have been made. */
function xeroCaller(accessToken: string, integration: Integration): XeroCall {
  return async (method, path, body, headers) => {
    let response: Response;
    try {
      response = await fetch(`https://api.xero.com/api.xro/2.0/${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Xero-tenant-id": integration.tenantId!,
          "Content-Type": "application/json",
          Accept: "application/json",
          ...headers,
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(XERO_REQUEST_TIMEOUT_MS),
      });
    } catch (cause) {
      if (method === "GET") throw cause;
      throw new SyncUnknownError("Xero", { cause });
    }
    if (response.status === 401 || response.status === 403) {
      await refreshForNextTry(integration, response.status);
    }
    return response;
  };
}

/**
 * RA-920: the access token expired or was revoked. Renewed and stored, so the
 * next try has a live one. Always throws: nothing was done in Xero.
 */
async function refreshForNextTry(integration: Integration, status: number): Promise<never> {
  console.warn(
    `[Xero] Token error (${status}) on integration ${integration.id} — refreshing token for next retry`,
  );
  const credResult = await getValidXeroAccessToken(integration.id, { forceRefresh: true, expectedTenantId: integration.tenantId ?? undefined, expectedUserId: integration.userId, expectedWorkspaceId: integration.workspaceId });
  if (!credResult.ok) {
    throw new Error(
      `Xero token refresh failed (integration ${integration.id}): ${credResult.reason}${
        credResult.detail ? ` — ${credResult.detail}` : ""
      }`,
      { cause: credResult.cause },
    );
  }
  throw new Error(`Xero ${status} — token refreshed, will retry on next queue run`);
}

interface XeroInvoiceThere {
  InvoiceID: string;
  InvoiceNumber?: string;
  Type?: string;
  Status?: string;
  Url?: string;
  Total?: number;
  AmountPaid?: number;
  AmountCredited?: number;
  Contact?: { Name?: string };
}

const ourPath = (invoiceId: string) => `/dashboard/invoices/${invoiceId}`;
// Xero ids are GUIDs, which compare without case.
const sameId = (a: unknown, b: unknown) => String(a).toLowerCase() === String(b).toLowerCase();

/** The invoice with this id, or null when this organisation has none. */
async function readXeroInvoice(call: XeroCall, id: string): Promise<XeroInvoiceThere | null> {
  const response = await call("GET", `Invoices/${encodeURIComponent(id)}`);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Xero could not be asked for invoice ${id} (${response.status})`);
  const found = (await response.json())?.Invoices?.[0] as XeroInvoiceThere | undefined;
  if (!sameId(found?.InvoiceID, id)) {
    throw new Error(`Xero answered for invoice ${found?.InvoiceID}, not ${id}`);
  }
  return found!;
}

/** Is its link the address of our invoice? Null when it has no link. */
function linksTo(there: XeroInvoiceThere, invoiceId: string | undefined): boolean | null {
  if (!there.Url?.trim()) return null;
  try {
    const { origin, pathname } = new URL(there.Url);
    return (
      !!invoiceId &&
      origin === new URL(getAppUrl()).origin &&
      pathname.replace(/\/+$/, "") === ourPath(invoiceId)
    );
  } catch {
    return false;
  }
}

/** Refuses a linked invoice that is now something else. Nothing is sent yet. */
function checkItIsOurs(there: XeroInvoiceThere, invoice: { id?: string; invoiceNumber: string }) {
  if (there.Status === "VOIDED" || there.Status === "DELETED") {
    throw new SyncRefusedError(
      `This invoice was ${there.Status.toLowerCase()} in Xero, so nothing was sent. To bill it there again, make a new invoice.`,
    );
  }
  if (there.Status === "PAID") {
    throw new SyncRefusedError(
      "This invoice is in Xero and paid there, so Xero no longer lets it be changed. Nothing was sent.",
    );
  }
  // One sent before its address went with it is known by its number.
  const ours = linksTo(there, invoice.id) ?? there.InvoiceNumber === invoice.invoiceNumber;
  if ((there.Type ?? "ACCREC") !== "ACCREC" || !ours) {
    throw new SyncRefusedError(
      `The invoice this was linked to in Xero is now number ${there.InvoiceNumber ?? "unknown"}, so nothing was sent or changed. Check that one in Xero.`,
    );
  }
}

async function saysNumberTaken(response: Response): Promise<boolean> {
  if (response.status === 409) return true;
  if (response.status !== 400) return false;
  const body = await response.clone().json().catch(() => null);
  return /invoice\s*(#|number|no\b)[^"]*must be unique/i.test(JSON.stringify(body));
}

/**
 * The invoice a try of this one's own made, or null. Its address says so; a
 * number and a customer's name can be another job's. Only the invoice itself
 * gives its address, so each one with the number is read.
 */
async function findOurInvoice(
  call: XeroCall,
  invoice: { id?: string; invoiceNumber: string },
): Promise<XeroInvoiceThere | null> {
  const number = invoice.invoiceNumber;
  const listed = await listXeroInvoices(call, `InvoiceNumbers=${encodeURIComponent(number)}`);
  return firstOfOurs(call, listed, invoice.id);
}

const PAGE_SIZE = 100;
const MAX_PAGES = 5;
const MAX_READS = 25;

/**
 * The one a try before made, whatever its number is now: among those changed
 * since that try began, for the same customer or the same amount. Refuses when
 * there are too many to read, because a second invoice is worse than waiting.
 */
async function findMadeSince(
  call: XeroCall,
  invoice: { id?: string; invoiceNumber: string; customerName?: string; totalIncGST?: number },
  since: Date,
): Promise<XeroInvoiceThere | null> {
  const from = new Date(since.getTime() - 5 * 60_000).toISOString().slice(0, 19);
  const likely: XeroInvoiceThere[] = [];
  for (let page = 1; ; page++) {
    const listed = await listXeroInvoices(call, `page=${page}&pageSize=${PAGE_SIZE}`, { "If-Modified-Since": from });
    likely.push(
      ...listed.filter(
        (one) =>
          one.InvoiceNumber === invoice.invoiceNumber ||
          one.Contact?.Name?.trim().toLowerCase() === invoice.customerName?.trim().toLowerCase() ||
          Math.round(Number(one.Total) * 100) === invoice.totalIncGST,
      ),
    );
    if (listed.length < PAGE_SIZE) break;
    if (page === MAX_PAGES) throw tooManyToCheck();
  }
  if (likely.length > MAX_READS) throw tooManyToCheck();
  return firstOfOurs(call, likely, invoice.id);
}

const tooManyToCheck = () =>
  new SyncRefusedError(
    "A try before may have put this invoice in Xero, and too much has changed there since to find it. Look for it in Xero. Nothing was sent.",
  );

async function listXeroInvoices(
  call: XeroCall,
  query: string,
  headers?: Record<string, string>,
): Promise<XeroInvoiceThere[]> {
  const response = await call("GET", `Invoices?${query}`, undefined, headers);
  // Nothing has changed since.
  if (response.status === 304) return [];
  if (!response.ok) throw new Error(`Xero could not be asked for its invoices (${response.status})`);
  const { Invoices } = (await response.json()) as { Invoices?: XeroInvoiceThere[] };
  if (!Array.isArray(Invoices)) throw new Error("Xero gave no list of invoices");
  return Invoices;
}

/** One that still stands, before one that was voided. */
async function firstOfOurs(
  call: XeroCall,
  listed: XeroInvoiceThere[],
  invoiceId: string | undefined,
): Promise<XeroInvoiceThere | null> {
  let gone: XeroInvoiceThere | null = null;
  for (const { InvoiceID } of listed) {
    const there = await readXeroInvoice(call, InvoiceID);
    if (!there || (there.Type ?? "ACCREC") !== "ACCREC" || !linksTo(there, invoiceId)) continue;
    if (there.Status !== "VOIDED" && there.Status !== "DELETED") return there;
    gone ??= there;
  }
  return gone;
}

/**
 * Get invoice from Xero by ID
 */
export async function getXeroInvoice(
  externalInvoiceId: string,
  integration: Integration,
) {
  const accessToken = await getInvoiceAccessToken(integration);

  const response = await fetch(
    `https://api.xero.com/api.xro/2.0/Invoices/${externalInvoiceId}`,
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Xero-tenant-id": integration.tenantId!,
        Accept: "application/json",
      },
    },
  );

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw new Error(
      `Xero API error: ${response.statusText} - ${JSON.stringify(errorData)}`,
    );
  }

  const data = await response.json();
  return data.Invoices[0];
}

/**
 * Update invoice status in Xero (e.g., mark as paid)
 */
export async function updateXeroInvoiceStatus(
  externalInvoiceId: string,
  status: "AUTHORISED" | "PAID" | "VOIDED",
  integration: Integration,
) {
  const accessToken = await getInvoiceAccessToken(integration);

  const response = await fetch(
    `https://api.xero.com/api.xro/2.0/Invoices/${externalInvoiceId}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Xero-tenant-id": integration.tenantId!,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        Invoices: [{ InvoiceID: externalInvoiceId, Status: status }],
      }),
    },
  );

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw new Error(
      `Xero API error: ${response.statusText} - ${JSON.stringify(errorData)}`,
    );
  }

  return await response.json();
}

/**
 * RA-870: Format an 11-digit ABN to Xero TaxNumber format (XX XXX XXX XXX).
 * Returns null if the input is not a valid 11-digit ABN.
 */
export function formatABN(abn: string | null | undefined): string | null {
  if (!abn) return null;
  const digits = abn.replace(/\D/g, "");
  if (digits.length !== 11) return null;
  return `${digits.slice(0, 2)} ${digits.slice(2, 5)} ${digits.slice(5, 8)} ${digits.slice(8, 11)}`;
}

/**
 * Helper: Map RestoreAssist invoice status to Xero status
 */
function mapInvoiceStatusToXero(
  status: string,
): "DRAFT" | "SUBMITTED" | "AUTHORISED" {
  switch (status) {
    case "DRAFT":
      return "DRAFT";
    case "SENT":
    case "VIEWED":
      return "SUBMITTED";
    case "PARTIALLY_PAID":
    case "PAID":
    case "OVERDUE":
      return "AUTHORISED"; // Must be authorised to accept payments
    default:
      return "DRAFT";
  }
}

/**
 * Helper: Format date for Xero API (YYYY-MM-DD)
 */
function formatDateForXero(date: Date | string): string {
  const d = new Date(date);
  return d.toISOString().split("T")[0];
}
