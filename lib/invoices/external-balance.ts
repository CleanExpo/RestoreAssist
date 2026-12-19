/**
 * What an accounting system's balance may do to an invoice here (RA-9211).
 *
 * Xero only knows the payments it holds. A bank transfer, cash or card payment
 * recorded in RestoreAssist may never have reached it (sending is off, the
 * payment is older than the switch, or Xero refused it), so Xero can report
 * more owing than is true. Copying its figures wiped those payments and the
 * client was chased for money already paid.
 *
 * The rule: Xero can only reduce what is owed, never raise it. `amountPaid`
 * is always the total less what is owed, because the payments route refuses an
 * invoice whose paid and owing figures do not add up to its total. So a credit
 * note in Xero counts as settled money here.
 *
 * Only an invoice that is waiting for payment is changed: a draft, cancelled,
 * written-off or refunded one keeps its figures.
 *
 * Limit, on purpose: when a payment here and a different payment in Xero are
 * both unknown to the other side, the larger single figure wins and the two
 * are not added, because Xero may already hold the one recorded here.
 *
 * The one owner of this rule: the 15-minute poll and the webhook both call it.
 */
import { OUTSTANDING_STATUSES } from "@/lib/invoice-status";

export interface LocalBalance {
  status: string;
  totalIncGST: number;
  amountPaid: number;
  amountDue: number;
}

export interface PartPaymentUpdate {
  amountPaid?: number;
  amountDue?: number;
  status?: "PARTIALLY_PAID";
}

/**
 * The change to write for a part-payment reported by Xero, or null when there
 * is nothing to change. Full settlement is not handled here.
 */
export function partPaymentUpdate(
  local: LocalBalance,
  externalAmountDue: number,
): PartPaymentUpdate | null {
  if (!(OUTSTANDING_STATUSES as readonly string[]).includes(local.status)) {
    return null;
  }
  const update: PartPaymentUpdate = {};
  let paid = local.amountPaid;
  if (
    externalAmountDue > 0 &&
    externalAmountDue < local.amountDue &&
    externalAmountDue < local.totalIncGST
  ) {
    paid = local.totalIncGST - externalAmountDue;
    update.amountPaid = paid;
    update.amountDue = externalAmountDue;
  }
  if (paid > 0 && local.status !== "PARTIALLY_PAID") {
    update.status = "PARTIALLY_PAID";
  }
  return Object.keys(update).length > 0 ? update : null;
}
