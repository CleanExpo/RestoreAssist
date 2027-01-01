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
import { isValidXeroAccountCode } from "./xero/account-code-resolver";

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

interface XeroInvoice {
  InvoiceID?: string;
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
  DateString: string;
  DueDateString: string;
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

  // Named by its id once it is there. By number alone, Xero would change
  // whichever invoice has that number.
  const existingId =
    invoice.externalInvoiceId &&
    (!invoice.externalSyncProvider ||
      String(invoice.externalSyncProvider).toUpperCase() === "XERO")
      ? String(invoice.externalInvoiceId)
      : undefined;

  // Prepare Xero invoice payload
  const xeroInvoice: XeroInvoice = {
    ...(existingId && { InvoiceID: existingId }),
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
    InvoiceNumber: invoice.invoiceNumber,
    Status: xeroStatus,
    LineItems: invoice.lineItems.map((item: any) => {
      // RA-855: Tracking categories let Xero reports slice by Damage Type + State
      const tracking: Array<{ Name: string; Option: string }> = [];
      if (invoice.damageType)
        tracking.push({ Name: "Damage Type", Option: invoice.damageType });
      tracking.push({ Name: "State", Option: invoice.propertyState ?? "QLD" });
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
        LineAmount: (item.subtotal / 100).toFixed(2),
        TrackingCategories: tracking,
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

  // Make API request to Xero
  const response = await fetch("https://api.xero.com/api.xro/2.0/Invoices", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Xero-tenant-id": integration.tenantId!,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ Invoices: [xeroInvoice] }),
  });

  // RA-920: Smart error code handling — recover from transient failures instead of
  // dead-lettering jobs that could succeed on retry with a refreshed token.
  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));

    // 409 Conflict: invoice already exists in Xero — switch to full update path.
    // Xero may return the existing InvoiceID in the Invoices array or Extensions.
    if (response.status === 409) {
      const existingId: string | undefined =
        errorData?.Invoices?.[0]?.InvoiceID ??
        errorData?.Extensions?.InvoiceID ??
        undefined;

      if (existingId) {
        console.log(
          `[Xero] Invoice already exists (${existingId}), switching to full update path`,
        );
        // POST the complete invoice payload to the existing Xero InvoiceID.
        // Xero uses POST (not PUT) for both create and update on /Invoices/{InvoiceID}.
        const updateResponse = await fetch(
          `https://api.xero.com/api.xro/2.0/Invoices/${existingId}`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "Xero-tenant-id": integration.tenantId!,
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: JSON.stringify({
              Invoices: [{ ...xeroInvoice, InvoiceID: existingId }],
            }),
          },
        );
        if (!updateResponse.ok) {
          const updateErrorData = await updateResponse.json().catch(() => ({}));
          throw new Error(
            `Xero update failed (${updateResponse.status}) for InvoiceID ${existingId}: ${JSON.stringify(updateErrorData)}`,
          );
        }
        const updateData = await updateResponse.json().catch(() => ({}));
        const updated = updateData?.Invoices?.[0] as
          | XeroInvoiceResponse
          | undefined;
        if (!updated) {
          throw new Error(
            `Xero update returned empty response for InvoiceID ${existingId}: ${JSON.stringify(updateData)}`,
          );
        }
        return {
          invoiceId: updated.InvoiceID,
          invoiceNumber: updated.InvoiceNumber,
          status: updated.Status,
          total: updated.Total,
          amountDue: updated.AmountDue,
          provider: "xero",
          rawResponse: updated,
        };
      }
      // No existing ID recoverable — throw so queue retries
      throw new Error(
        `Xero 409 Conflict — could not recover existing InvoiceID: ${JSON.stringify(errorData)}`,
      );
    }

    // 401 Unauthorized / 403 Forbidden: access token expired or revoked.
    // Proactively refresh via token-manager so the next queue retry uses a live token.
    if (response.status === 401 || response.status === 403) {
      console.warn(
        `[Xero] Token error (${response.status}) on integration ${integration.id} — refreshing token for next retry`,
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
      // The service stored the refreshed token in the DB; next _processJob
      // run will load the fresh integration row.
      throw new Error(
        `Xero ${response.status} — token refreshed, will retry on next queue run`,
      );
    }

    // 400 Bad Request / 404 Not Found: payload or data problem — not recoverable by retry.
    // Queue will exhaust retries and set status FAILED; error message is the audit trail.
    if (response.status === 400 || response.status === 404) {
      const detail =
        errorData?.ValidationErrors?.map(
          (e: { Message: string }) => e.Message,
        ).join("; ") ??
        errorData?.Detail ??
        response.statusText;
      throw new Error(
        `Xero ${response.status} (non-recoverable): ${detail} — ${JSON.stringify(errorData)}`,
      );
    }

    // Catch-all for unexpected status codes — retryable
    throw new Error(
      `Xero API error ${response.status}: ${response.statusText} — ${JSON.stringify(errorData)}`,
    );
  }

  const data = await response.json();

  if (!data.Invoices || data.Invoices.length === 0) {
    throw new Error("No invoice returned from Xero API");
  }

  const xeroInvoiceResponse = data.Invoices[0] as XeroInvoiceResponse;
  if (existingId && xeroInvoiceResponse.InvoiceID?.toLowerCase() !== existingId.toLowerCase()) {
    throw new Error(`Xero answered for invoice ${xeroInvoiceResponse.InvoiceID}, not ${existingId}`);
  }

  return {
    invoiceId: xeroInvoiceResponse.InvoiceID,
    invoiceNumber: xeroInvoiceResponse.InvoiceNumber,
    status: xeroInvoiceResponse.Status,
    total: xeroInvoiceResponse.Total,
    amountDue: xeroInvoiceResponse.AmountDue,
    provider: "xero",
    rawResponse: xeroInvoiceResponse,
  };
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
