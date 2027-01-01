"use client";

/**
 * Payment terms for this one job (founder ruling 17/12/2026: the business sets
 * a default, each client carries its own terms, and a single job can override
 * both). Saves through PUT /api/estimates/[id]/terms, which owns the rules:
 * owner or manager of the business that owns the job, and terms are fixed
 * once the client has accepted the quote.
 */
import { useEffect, useState } from "react";
import toast from "react-hot-toast";
import { Button } from "@/components/ui/button";
import { apiErrorMessage } from "@/lib/api-error-message";
import {
  EMPTY_TERMS,
  PaymentTermsFields,
  termsFromApi,
  termsToApi,
  type TermsValue,
} from "@/components/invoices/PaymentTermsFields";

const FROZEN = new Set(["APPROVED", "LOCKED"]);

/** Pure: read the job's saved override from the estimate the API returns. */
export function jobTermsFromEstimate(estimate: unknown): TermsValue {
  if (!estimate || typeof estimate !== "object") return EMPTY_TERMS;
  return termsFromApi(estimate as Parameters<typeof termsFromApi>[0]);
}

export function EstimateJobTerms({
  estimateId,
  status,
}: {
  estimateId?: string | null;
  status?: string | null;
}) {
  const [value, setValue] = useState<TermsValue>(EMPTY_TERMS);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const frozen = !!status && FROZEN.has(status);

  useEffect(() => {
    if (!estimateId) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/estimates/${encodeURIComponent(estimateId)}`);
        if (!res.ok) return;
        const body = (await res.json()) as { estimate?: unknown };
        if (!cancelled) setValue(jobTermsFromEstimate(body.estimate));
      } catch {
        // Leave the blank choice: the client's or business's terms apply.
      } finally {
        if (!cancelled) setLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [estimateId]);

  if (!estimateId) {
    return (
      <p className="text-sm text-slate-400">
        Save the quote first, then you can set payment terms for this job.
      </p>
    );
  }

  const save = async () => {
    setSaving(true);
    try {
      const res = await fetch(`/api/estimates/${encodeURIComponent(estimateId)}/terms`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(termsToApi(value)),
      });
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        toast.error(apiErrorMessage(body) ?? "The payment terms couldn't be saved.");
        return;
      }
      toast.success(
        value.termsType
          ? "Payment terms saved for this job."
          : "This job now uses the client's or your business's terms.",
      );
    } catch {
      toast.error("The payment terms couldn't be saved. Check your connection.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="space-y-3" aria-labelledby="job-terms-heading">
      <div>
        <h4 id="job-terms-heading" className="font-semibold text-white">
          Payment terms for this job
        </h4>
        <p className="text-sm text-slate-400">
          Leave it on the first choice to use this client's terms, or your business's default.
        </p>
      </div>
      <PaymentTermsFields
        id="job-terms"
        value={value}
        onChange={setValue}
        inheritLabel="Use this client's or my business's terms"
        disabled={frozen || !loaded || saving}
      />
      {frozen ? (
        <p className="text-sm text-slate-400">
          The client has accepted this quote, so its payment terms are fixed. Make a new version
          to change them.
        </p>
      ) : (
        <Button type="button" onClick={save} disabled={!loaded || saving}>
          {saving ? "Saving…" : "Save payment terms"}
        </Button>
      )}
    </section>
  );
}
