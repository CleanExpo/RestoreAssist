"use client";

/**
 * How this business takes payment from its clients.
 *
 * Founder ruling, Phill McGurk, 17/12/2026: every licence records invoice
 * payments, and each business sets how its clients pay. What is saved here
 * prints as "How to pay" on the invoice PDF and the client's invoice link.
 * Card payments online are separate: they need the Payments add-on and the
 * business's own Stripe account.
 */

import { apiErrorMessage } from "@/lib/api-error-message";
import { useEffect, useState } from "react";
import toast from "react-hot-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  METHOD_LABELS,
  OFFERABLE_METHODS,
  type OfferableMethod,
} from "@/lib/invoices/payment-methods";
import {
  EMPTY_TERMS,
  PaymentTermsFields,
  termsFromApi,
  termsToApi,
  type TermsValue,
} from "@/components/invoices/PaymentTermsFields";

interface Form {
  acceptedMethods: OfferableMethod[];
  bankAccountName: string;
  bankBsb: string;
  bankAccountNumber: string;
  payId: string;
  instructions: string;
  remindersEnabled: boolean;
  terms: TermsValue;
  pushPaymentsToXero: boolean;
  xeroPaymentAccountCode: string;
}

const EMPTY: Form = {
  acceptedMethods: ["BANK_TRANSFER"],
  bankAccountName: "",
  bankBsb: "",
  bankAccountNumber: "",
  payId: "",
  instructions: "",
  remindersEnabled: false,
  terms: EMPTY_TERMS,
  pushPaymentsToXero: false,
  xeroPaymentAccountCode: "",
};

export default function PaymentSettingsPage() {
  const [form, setForm] = useState<Form>(EMPTY);
  const [canEdit, setCanEdit] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    fetch("/api/invoices/payment-settings")
      .then(async (r) => {
        if (!r.ok) throw new Error(apiErrorMessage(await r.json().catch(() => null)) ?? "Could not load");
        return r.json();
      })
      .then(({ data }) => {
        if (!live) return;
        setCanEdit(Boolean(data.canEdit));
        const s = data.settings;
        if (s) {
          setForm({
            acceptedMethods: s.acceptedMethods,
            bankAccountName: s.bankAccountName ?? "",
            bankBsb: s.bankBsb ?? "",
            bankAccountNumber: s.bankAccountNumber ?? "",
            payId: s.payId ?? "",
            instructions: s.instructions ?? "",
            remindersEnabled: Boolean(s.remindersEnabled),
            terms: termsFromApi(s),
            pushPaymentsToXero: Boolean(s.pushPaymentsToXero),
            xeroPaymentAccountCode: s.xeroPaymentAccountCode ?? "",
          });
        }
      })
      .catch((e: Error) => toast.error(e.message))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, []);

  const toggle = (m: OfferableMethod, on: boolean) =>
    setForm((f) => ({
      ...f,
      acceptedMethods: on
        ? [...f.acceptedMethods.filter((x) => x !== m), m]
        : f.acceptedMethods.filter((x) => x !== m),
    }));

  const save = async () => {
    setSaving(true);
    try {
      const r = await fetch("/api/invoices/payment-settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...form,
          terms: undefined,
          ...termsToApi(form.terms),
          bankAccountName: form.bankAccountName || null,
          bankBsb: form.bankBsb || null,
          bankAccountNumber: form.bankAccountNumber || null,
          payId: form.payId || null,
          instructions: form.instructions || null,
          xeroPaymentAccountCode: form.xeroPaymentAccountCode || null,
        }),
      });
      const body = await r.json();
      if (!r.ok) throw new Error(apiErrorMessage(body) ?? "Could not save");
      toast.success("Saved. New invoices show these payment details.");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const bank = form.acceptedMethods.includes("BANK_TRANSFER");

  return (
    <div className="max-w-2xl space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>How clients pay you</CardTitle>
          <CardDescription>
            Choose how your clients can pay. These details print as &ldquo;How
            to pay&rdquo; on every invoice and on the client&rsquo;s invoice
            link. Recording a payment against an invoice is included in every
            licence.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {loading ? (
            <p className="text-sm text-slate-500">Loading…</p>
          ) : (
            <fieldset disabled={!canEdit || saving} className="space-y-6">
              {!canEdit && (
                <p className="text-sm text-slate-600">
                  Only the business owner can change these details.
                </p>
              )}
              <div className="space-y-2">
                <Label>Accepted payment methods</Label>
                {OFFERABLE_METHODS.map((m) => (
                  <label key={m} className="flex items-center gap-2 text-sm">
                    <Checkbox
                      checked={form.acceptedMethods.includes(m)}
                      onCheckedChange={(c) => toggle(m, c === true)}
                    />
                    {METHOD_LABELS[m]}
                  </label>
                ))}
              </div>

              {bank && (
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-1 sm:col-span-2">
                    <Label htmlFor="pay-name">Account name</Label>
                    <Input
                      id="pay-name"
                      value={form.bankAccountName}
                      onChange={(e) =>
                        setForm((f) => ({ ...f, bankAccountName: e.target.value }))
                      }
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="pay-bsb">BSB (Australia)</Label>
                    <Input
                      id="pay-bsb"
                      inputMode="numeric"
                      value={form.bankBsb}
                      onChange={(e) =>
                        setForm((f) => ({ ...f, bankBsb: e.target.value }))
                      }
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="pay-acct">Account number</Label>
                    <Input
                      id="pay-acct"
                      inputMode="numeric"
                      value={form.bankAccountNumber}
                      onChange={(e) =>
                        setForm((f) => ({ ...f, bankAccountNumber: e.target.value }))
                      }
                    />
                  </div>
                  <div className="space-y-1 sm:col-span-2">
                    <Label htmlFor="pay-payid">PayID (optional)</Label>
                    <Input
                      id="pay-payid"
                      value={form.payId}
                      onChange={(e) =>
                        setForm((f) => ({ ...f, payId: e.target.value }))
                      }
                    />
                  </div>
                </div>
              )}

              <div className="space-y-1">
                <Label htmlFor="pay-notes">Anything else clients should know</Label>
                <Textarea
                  id="pay-notes"
                  maxLength={500}
                  value={form.instructions}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, instructions: e.target.value }))
                  }
                />
              </div>

              <div className="space-y-2 rounded-lg border border-slate-200 dark:border-slate-700 p-4">
                <p className="font-medium text-sm">When clients pay you</p>
                <p className="text-sm text-slate-600 dark:text-slate-400">
                  Your default. You can set different terms on each client
                  (a homeowner, a commercial client, or an insurer you have an
                  agreement with) and on a single job.
                </p>
                <PaymentTermsFields
                  id="biz-terms"
                  value={form.terms}
                  onChange={(terms) => setForm((f) => ({ ...f, terms }))}
                />
              </div>

              <div className="space-y-1 rounded-lg border border-slate-200 dark:border-slate-700 p-4">
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox
                    checked={form.remindersEnabled}
                    onCheckedChange={(c) =>
                      setForm((f) => ({ ...f, remindersEnabled: c === true }))
                    }
                  />
                  <span>
                    <span className="font-medium">Send payment reminders automatically</span>
                    <span className="block text-slate-600 dark:text-slate-400">
                      Your client is emailed 3 days before an invoice is due, on
                      the due date, and at 7, 14 and 30 days overdue. Reminders
                      stop as soon as the invoice is paid. Replies go to your
                      business email.
                    </span>
                  </span>
                </label>
              </div>

              <div className="space-y-3 rounded-lg border border-slate-200 dark:border-slate-700 p-4">
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox
                    checked={form.pushPaymentsToXero}
                    onCheckedChange={(c) =>
                      setForm((f) => ({ ...f, pushPaymentsToXero: c === true }))
                    }
                  />
                  <span>
                    <span className="font-medium">Send payments to Xero</span>
                    <span className="block text-slate-600 dark:text-slate-400">
                      Payments you record here, and card payments your clients
                      make online, are added to the matching invoice in Xero.
                      Only payments recorded after you switch this on are sent,
                      so nothing you have already entered in Xero is doubled.
                      Needs the Bookkeeping add-on and a Xero connection.
                    </span>
                  </span>
                </label>
                {form.pushPaymentsToXero && (
                  <div className="space-y-1 max-w-xs">
                    <Label htmlFor="pay-xero-acct">Xero bank account code</Label>
                    <Input
                      id="pay-xero-acct"
                      placeholder="For example 090"
                      value={form.xeroPaymentAccountCode}
                      onChange={(e) =>
                        setForm((f) => ({ ...f, xeroPaymentAccountCode: e.target.value }))
                      }
                    />
                  </div>
                )}
              </div>

              {canEdit && (
                <Button onClick={save} disabled={saving}>
                  {saving ? "Saving…" : "Save"}
                </Button>
              )}
            </fieldset>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
