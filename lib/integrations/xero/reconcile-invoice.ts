/**
 * Brings one invoice up to Xero's record of it. Both callers, the webhook
 * drain and the regular check, come through here, so a payment is treated the
 * same whichever hears of it first. What to do with the record is decided in
 * lib/invoices/external-payment.ts.
 */
import { readXeroInvoiceRecord } from "@/lib/integrations/xero/invoice-balance";
import {
  applyExternalBalance,
  ExternalRecordBehindError,
  reportVoided,
  type ExternalBalanceOutcome,
} from "@/lib/invoices/external-payment";

export async function reconcileXeroInvoice(input: {
  /** Xero's answer to GET Invoices/{id}, asked for anew each time. */
  readInvoice: () => Promise<unknown>;
  invoiceId: string;
  invoiceScope: Parameters<typeof applyExternalBalance>[0]["invoiceScope"];
  xeroInvoiceId: string;
  webhookEventId?: string;
  /** A payment Xero has told us of, which its invoice must therefore list. */
  paymentId?: string;
}): Promise<ExternalBalanceOutcome> {
  const { xeroInvoiceId, paymentId } = input;
  const attempt = async (final: boolean) => {
    const { voided, ...balance } = readXeroInvoiceRecord(await input.readInvoice(), xeroInvoiceId);
    const ref = {
      invoiceId: input.invoiceId,
      invoiceScope: input.invoiceScope,
      provider: "XERO" as const,
      externalInvoiceId: xeroInvoiceId,
      webhookEventId: input.webhookEventId,
    };
    if (voided) return await reportVoided(ref);
    if (paymentId && !balance.payments.some(({ id }) => id.toLowerCase() === paymentId.toLowerCase())) {
      if (!final) throw new ExternalRecordBehindError(input.invoiceId);
      // Not lost: the event is tried again, and the regular check reads it too.
      throw new Error(`Xero's invoice ${xeroInvoiceId} does not list payment ${paymentId} yet`);
    }
    return await applyExternalBalance({ ...ref, balance, final });
  };
  try {
    return await attempt(false);
  } catch (error) {
    // Another run recorded a payment while this answer was in flight.
    if (!(error instanceof ExternalRecordBehindError)) throw error;
    return await attempt(true);
  }
}
