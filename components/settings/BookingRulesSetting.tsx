"use client";

/**
 * Booking rules (founder ruling 17/12/2026): how this business takes on a job
 * is its own choice. Every switch here is optional.
 */
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { apiErrorMessage } from "@/lib/api-error-message";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

interface Rules {
  autoSendAuthorityForm: boolean;
  authorityFormIncludeRates: boolean;
  bookingRequiresSignedAuthority: boolean;
  bookingRequiresDeposit: boolean;
  bookingDepositMode: "FIXED" | "PERCENT" | null;
  bookingDepositCents: number | null;
  bookingDepositPercent: number | null;
  bookingOverrideRole: "OWNER" | "OWNER_OR_MANAGER";
  firstReportRelease: "NONE" | "DEPOSIT_PAID" | "FULL_PAID";
}

function Toggle(props: {
  id: string;
  label: string;
  help: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="flex items-start gap-3">
      <input
        id={props.id}
        type="checkbox"
        className="mt-1 h-4 w-4"
        checked={props.checked}
        onChange={(e) => props.onChange(e.target.checked)}
      />
      <div>
        <Label htmlFor={props.id}>{props.label}</Label>
        <p className="text-sm text-slate-600 dark:text-slate-400">{props.help}</p>
      </div>
    </div>
  );
}

export function BookingRulesSetting() {
  const [rules, setRules] = useState<Rules | null>(null);
  const [depositDollars, setDepositDollars] = useState("");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/workspace/booking-rules")
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (!j?.data) return;
        setRules(j.data);
        if (typeof j.data.bookingDepositCents === "number") {
          setDepositDollars((j.data.bookingDepositCents / 100).toFixed(2));
        }
      })
      .catch(() => setMessage("Could not load your booking rules."));
  }, []);

  if (!rules) return null;
  const set = <K extends keyof Rules>(key: K, value: Rules[K]) =>
    setRules((r) => (r ? { ...r, [key]: value } : r));

  const save = async () => {
    setSaving(true);
    setMessage(null);
    const dollars = Number(depositDollars);
    const body: Partial<Rules> = {
      ...rules,
      bookingDepositCents:
        rules.bookingDepositMode === "FIXED" && depositDollars.trim() && Number.isFinite(dollars)
          ? Math.round(dollars * 100)
          : rules.bookingDepositMode === "FIXED"
            ? null
            : rules.bookingDepositCents,
    };
    const res = await fetch("/api/workspace/booking-rules", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const j = await res.json().catch(() => ({}));
    setSaving(false);
    if (res.ok) {
      setRules(j.data);
      setMessage("Saved.");
    } else {
      setMessage(apiErrorMessage(j) ?? "Could not save.");
    }
  };

  return (
    <section className="rounded-xl border border-slate-200/80 dark:border-slate-700/80 px-5 py-4 space-y-4">
      <div>
        <h2 className="font-medium text-slate-900 dark:text-white">Booking rules</h2>
        <p className="text-sm text-slate-600 dark:text-slate-400">
          How your business takes on a new job. Every rule is your choice.
        </p>
      </div>

      <Toggle
        id="auto-send-authority"
        label="Send the authority form automatically when a job is created"
        help="The client gets your introduction (from your business profile's About us) and the authority form to sign by email."
        checked={rules.autoSendAuthorityForm}
        onChange={(v) => set("autoSendAuthorityForm", v)}
      />
      <Toggle
        id="include-rates"
        label="Show my rates on the authority form"
        help="Optional. Shows the rates you've set in your pricing."
        checked={rules.authorityFormIncludeRates}
        onChange={(v) => set("authorityFormIncludeRates", v)}
      />
      <Toggle
        id="require-signature"
        label="Don't book or dispatch until the authority form is signed"
        help="The job can't be booked or a technician assigned until the client signs."
        checked={rules.bookingRequiresSignedAuthority}
        onChange={(v) => set("bookingRequiresSignedAuthority", v)}
      />
      <Toggle
        id="require-deposit"
        label="Don't book until a minimum deposit is paid"
        help="Read from the payments recorded on the job's invoices."
        checked={rules.bookingRequiresDeposit}
        onChange={(v) => set("bookingRequiresDeposit", v)}
      />
      {rules.bookingRequiresDeposit && (
        <div className="ml-7 space-y-2">
          <div className="flex gap-4 text-sm">
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="deposit-mode"
                checked={rules.bookingDepositMode !== "PERCENT"}
                onChange={() => set("bookingDepositMode", "FIXED")}
              />
              A fixed amount
            </label>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="deposit-mode"
                checked={rules.bookingDepositMode === "PERCENT"}
                onChange={() => set("bookingDepositMode", "PERCENT")}
              />
              A percentage of the quote
            </label>
          </div>
          {rules.bookingDepositMode === "PERCENT" ? (
            <div className="max-w-[10rem]">
              <Label htmlFor="deposit-percent">Percent of the quote</Label>
              <Input
                id="deposit-percent"
                inputMode="numeric"
                value={rules.bookingDepositPercent ?? ""}
                onChange={(e) =>
                  set(
                    "bookingDepositPercent",
                    e.target.value ? Number.parseInt(e.target.value, 10) : null,
                  )
                }
              />
            </div>
          ) : (
            <div className="max-w-[10rem]">
              <Label htmlFor="deposit-amount">Minimum deposit ($)</Label>
              <Input
                id="deposit-amount"
                inputMode="decimal"
                value={depositDollars}
                onChange={(e) => {
                  setDepositDollars(e.target.value);
                  if (rules.bookingDepositMode == null) set("bookingDepositMode", "FIXED");
                }}
              />
            </div>
          )}
        </div>
      )}

      <div className="space-y-1">
        <Label htmlFor="override-role">Who may book anyway, with a recorded reason</Label>
        <select
          id="override-role"
          className="block rounded border px-2 py-1 text-sm"
          value={rules.bookingOverrideRole}
          onChange={(e) => set("bookingOverrideRole", e.target.value as Rules["bookingOverrideRole"])}
        >
          <option value="OWNER">The owner only</option>
          <option value="OWNER_OR_MANAGER">The owner or a manager</option>
        </select>
      </div>

      <div className="space-y-1">
        <Label htmlFor="report-release">When the client gets their first report</Label>
        <select
          id="report-release"
          className="block rounded border px-2 py-1 text-sm"
          value={rules.firstReportRelease}
          onChange={(e) => set("firstReportRelease", e.target.value as Rules["firstReportRelease"])}
        >
          <option value="NONE">As soon as it's ready</option>
          <option value="DEPOSIT_PAID">Once the deposit is paid</option>
          <option value="FULL_PAID">Once the job is paid in full</option>
        </select>
      </div>

      <div className="flex items-center gap-3">
        <Button type="button" onClick={save} disabled={saving}>
          {saving ? "Saving…" : "Save booking rules"}
        </Button>
        {message && <p className="text-sm text-slate-600 dark:text-slate-400">{message}</p>}
      </div>
    </section>
  );
}
