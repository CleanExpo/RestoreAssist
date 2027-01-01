"use client";

/**
 * Pay actions on the public invoice page (founder, 17/12/2026).
 *
 * "Pay now" starts a Stripe Checkout on the restorer's own connected account
 * via POST /api/invoices/public/[token]/checkout. "Spread the cost" appears
 * only when this server has a finance partner set and the amount is $2,750 or
 * more (lib/invoices/finance-link.ts). Renders nothing when neither applies.
 */

import { useState } from "react";
import { Button } from "@/components/ui/button";

export interface PublicInvoicePayment {
  online: boolean;
  financeUrl: string | null;
}

export function PublicInvoicePayActions({
  token,
  payment,
}: {
  token: string;
  payment: PublicInvoicePayment | null;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!payment || (!payment.online && !payment.financeUrl)) return null;

  async function payNow() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/invoices/public/${encodeURIComponent(token)}/checkout`, {
        method: "POST",
        headers: { "Idempotency-Key": crypto.randomUUID() },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || typeof data?.url !== "string") {
        setError(data?.error?.message || "Online payment is not available right now.");
        return;
      }
      window.location.assign(data.url);
    } catch {
      setError("Online payment is not available right now.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="border-t border-slate-100 px-6 py-5 sm:px-8 space-y-3">
      <div className="flex flex-wrap gap-3">
        {payment.online && (
          <Button type="button" className="min-h-11" onClick={() => void payNow()} disabled={busy}>
            {busy ? "Opening payment…" : "Pay now"}
          </Button>
        )}
        {payment.financeUrl && (
          <Button asChild variant="outline" className="min-h-11">
            <a href={payment.financeUrl} target="_blank" rel="noopener noreferrer">
              Spread the cost
            </a>
          </Button>
        )}
      </div>
      {payment.financeUrl && (
        <p className="text-xs text-slate-500">
          Spreading the cost is offered by a finance partner under its own terms.
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}
