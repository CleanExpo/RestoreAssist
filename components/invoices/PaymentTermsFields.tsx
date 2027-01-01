"use client";

/**
 * Payment terms fields: used for the business default, each client, and a
 * single job. Founder ruling 17/12/2026: "There's no set way. It's their
 * business, they choose how they set it up."
 */
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  DEFAULT_NET_DAYS,
  resolveTerms,
  termsSentence,
} from "@/lib/invoices/payment-terms";

export interface TermsValue {
  termsType: string;
  depositPercent: string;
  netDays: string;
  termsNote: string;
}

export const EMPTY_TERMS: TermsValue = {
  termsType: "",
  depositPercent: "",
  netDays: "",
  termsNote: "",
};

export function termsFromApi(s: {
  termsType?: string | null;
  depositPercent?: number | null;
  netDays?: number | null;
  termsNote?: string | null;
} | null | undefined): TermsValue {
  return {
    termsType: s?.termsType ?? "",
    depositPercent: s?.depositPercent != null ? String(s.depositPercent) : "",
    netDays: s?.netDays != null ? String(s.netDays) : "",
    termsNote: s?.termsNote ?? "",
  };
}

/** Shape the API accepts. Blank type means "use the level above". */
export function termsToApi(v: TermsValue) {
  return {
    termsType: v.termsType || null,
    depositPercent: v.depositPercent === "" ? null : Number(v.depositPercent),
    netDays: v.netDays === "" ? null : Number(v.netDays),
    termsNote: v.termsNote || null,
  };
}

export function PaymentTermsFields({
  id,
  value,
  onChange,
  inheritLabel,
  disabled,
}: {
  id: string;
  value: TermsValue;
  onChange: (v: TermsValue) => void;
  /** When set, a blank choice is offered with this label (for a client or job). */
  inheritLabel?: string;
  disabled?: boolean;
}) {
  const set = (patch: Partial<TermsValue>) => onChange({ ...value, ...patch });
  const preview = value.termsType
    ? termsSentence(
        resolveTerms({
          job: {
            termsType: value.termsType,
            depositPercent: value.depositPercent ? Number(value.depositPercent) : null,
            netDays: value.netDays ? Number(value.netDays) : DEFAULT_NET_DAYS,
            termsNote: value.termsNote || null,
          },
        }),
      )
    : null;

  return (
    <fieldset className="space-y-3" disabled={disabled}>
      <div className="space-y-1">
        <Label htmlFor={`${id}-type`}>Payment terms</Label>
        <select
          id={`${id}-type`}
          className="w-full rounded-md border border-slate-300 dark:border-slate-700 bg-transparent px-3 py-2 text-sm"
          value={value.termsType}
          onChange={(e) => set({ termsType: e.target.value })}
        >
          {inheritLabel && <option value="">{inheritLabel}</option>}
          {!inheritLabel && <option value="">30 days from invoice (standard)</option>}
          <option value="NET_DAYS">Days from invoice</option>
          <option value="DEPOSIT">Deposit up front, balance on completion</option>
          <option value="UPFRONT">Full payment up front</option>
        </select>
      </div>
      {value.termsType === "DEPOSIT" && (
        <div className="space-y-1">
          <Label htmlFor={`${id}-deposit`}>Deposit (%)</Label>
          <Input
            id={`${id}-deposit`}
            inputMode="numeric"
            placeholder="50"
            value={value.depositPercent}
            onChange={(e) => set({ depositPercent: e.target.value.replace(/\D/g, "") })}
          />
        </div>
      )}
      {(value.termsType === "NET_DAYS" || value.termsType === "DEPOSIT") && (
        <div className="space-y-1">
          <Label htmlFor={`${id}-days`}>
            {value.termsType === "DEPOSIT" ? "Days to pay the balance" : "Days to pay"}
          </Label>
          <Input
            id={`${id}-days`}
            inputMode="numeric"
            placeholder={String(DEFAULT_NET_DAYS)}
            value={value.netDays}
            onChange={(e) => set({ netDays: e.target.value.replace(/\D/g, "") })}
          />
        </div>
      )}
      {value.termsType && (
        <div className="space-y-1">
          <Label htmlFor={`${id}-note`}>Agreement note (optional)</Label>
          <Textarea
            id={`${id}-note`}
            maxLength={500}
            placeholder="For example, the reference of an agreement you have with this client"
            value={value.termsNote}
            onChange={(e) => set({ termsNote: e.target.value })}
          />
        </div>
      )}
      {preview && (
        <p className="text-sm text-slate-600 dark:text-slate-400">
          Your client will read: “{preview}”
        </p>
      )}
    </fieldset>
  );
}
