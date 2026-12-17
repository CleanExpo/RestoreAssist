"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, Mail } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/**
 * "Your business email" (founder 17/12/2026). Customer emails (reports,
 * invoices, portal invitations) go out from the business's own address once a
 * Google Workspace or Microsoft 365 mailbox is connected. Owner only; the API
 * refuses everyone else. Shown in onboarding and on the email settings page.
 */

interface SenderView {
  displayName: string | null;
  businessEmail: string | null;
  replyTo: string | null;
  mode: "PLATFORM" | "GOOGLE" | "MICROSOFT";
  status: "NOT_CONNECTED" | "CONNECTED" | "NEEDS_RECONNECT";
  connectedEmail: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
}

interface FailureView {
  kind: "report" | "invoice";
  recordId: string;
  recipient: string;
  reason: string | null;
  failedAt: string;
}

interface Payload {
  sender: SenderView;
  available: { google: boolean; microsoft: boolean };
  failures: FailureView[];
}

const CONNECT_ERRORS: Record<string, string> = {
  "owner-only": "Only the business owner can connect the business mailbox.",
  "not-configured": "Mailbox sign-in isn't switched on for this RestoreAssist yet.",
  declined: "The mailbox connection was cancelled.",
  "connect-failed": "The mailbox couldn't be connected. Please try again.",
  "invalid-state": "That sign-in link expired. Please try again.",
};

export function BusinessEmailCard({ from = "settings" }: { from?: "setup" | "settings" }) {
  const [data, setData] = useState<Payload | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [form, setForm] = useState({ displayName: "", businessEmail: "", replyTo: "" });
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const res = await fetch("/api/settings/business-email");
      if (res.status === 403) {
        setLoadError("Only the business owner can set the business email.");
        return;
      }
      if (!res.ok) {
        setLoadError("Couldn't load your business email settings.");
        return;
      }
      const body = (await res.json()) as { data: Payload };
      setData(body.data);
      setForm({
        displayName: body.data.sender.displayName ?? "",
        businessEmail: body.data.sender.businessEmail ?? "",
        replyTo: body.data.sender.replyTo ?? "",
      });
    } catch {
      setLoadError("Couldn't load your business email settings.");
    }
  }, []);

  useEffect(() => {
    void load();
    const params = new URLSearchParams(window.location.search);
    const err = params.get("businessEmailError");
    if (params.get("businessEmail") === "connected") {
      setMessage("Mailbox connected. Customer emails now go out from your address.");
    } else if (err) {
      setMessage(CONNECT_ERRORS[err] ?? "The mailbox couldn't be connected.");
    }
  }, [load]);

  const save = async () => {
    setSaving(true);
    setMessage(null);
    try {
      const res = await fetch("/api/settings/business-email", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setMessage(body?.error?.message ?? "Couldn't save. Please try again.");
        return;
      }
      setMessage("Saved.");
      await load();
    } finally {
      setSaving(false);
    }
  };

  const disconnect = async () => {
    setSaving(true);
    setMessage(null);
    try {
      const res = await fetch("/api/settings/business-email", { method: "DELETE" });
      setMessage(res.ok ? "Mailbox disconnected. Emails go out in your business name via RestoreAssist." : "Couldn't disconnect. Please try again.");
      await load();
    } finally {
      setSaving(false);
    }
  };

  if (loadError) {
    return (
      <Card>
        <CardContent className="py-4 text-sm text-neutral-600">{loadError}</CardContent>
      </Card>
    );
  }
  if (!data) {
    return (
      <Card>
        <CardContent className="py-4 text-sm text-neutral-500">Loading your business email…</CardContent>
      </Card>
    );
  }

  const { sender, available, failures } = data;
  const connected = sender.status === "CONNECTED";
  const needsReconnect = sender.status === "NEEDS_RECONNECT";
  const providerLabel = sender.mode === "GOOGLE" ? "Google" : sender.mode === "MICROSOFT" ? "Microsoft 365" : null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Mail className="h-4 w-4" aria-hidden="true" />
          Your business email
        </CardTitle>
        <p className="text-sm text-neutral-500">
          Reports, invoices and portal invitations go to your customers from this address.
        </p>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="grid gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="be-display">Name customers see</Label>
            <Input
              id="be-display"
              value={form.displayName}
              maxLength={120}
              onChange={(e) => setForm({ ...form, displayName: e.target.value })}
              placeholder="Your business name"
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="be-email">Business email address</Label>
            <Input
              id="be-email"
              type="email"
              value={form.businessEmail}
              onChange={(e) => setForm({ ...form, businessEmail: e.target.value })}
              placeholder="office@yourbusiness.com.au"
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="be-reply">Replies go to (optional)</Label>
            <Input
              id="be-reply"
              type="email"
              value={form.replyTo}
              onChange={(e) => setForm({ ...form, replyTo: e.target.value })}
              placeholder="Same as above if left blank"
            />
          </div>
          <div>
            <Button type="button" onClick={() => void save()} disabled={saving}>
              Save
            </Button>
          </div>
        </div>

        <div className="space-y-3 border-t pt-4">
          {connected && (
            <p className="flex items-center gap-2 text-sm text-emerald-700 dark:text-emerald-300" role="status">
              <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
              Sending from {sender.connectedEmail ?? "your mailbox"} through {providerLabel}.
            </p>
          )}
          {needsReconnect && (
            <p className="flex items-start gap-2 text-sm text-amber-700 dark:text-amber-300" role="alert">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                Your mailbox needs reconnecting{sender.lastError ? `: ${sender.lastError}` : "."} Until then, emails go out in
                your business name via RestoreAssist, with replies to you.
              </span>
            </p>
          )}
          {!connected && !needsReconnect && (
            <p className="text-sm text-neutral-600">
              Not connected. Emails go out as “{form.displayName || "your business"} via RestoreAssist”, and replies come to
              you. Connect your mailbox so they come from your own address and land in your Sent folder.
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {available.google && (
              <Button asChild variant={connected ? "outline" : "default"}>
                <a href={`/api/oauth/business-email/google/start?from=${from}`}>
                  {sender.mode === "GOOGLE" ? "Reconnect Google" : "Connect Google Workspace or Gmail"}
                </a>
              </Button>
            )}
            {available.microsoft && (
              <Button asChild variant={connected ? "outline" : "default"}>
                <a href={`/api/oauth/business-email/microsoft/start?from=${from}`}>
                  {sender.mode === "MICROSOFT" ? "Reconnect Microsoft 365" : "Connect Microsoft 365"}
                </a>
              </Button>
            )}
            {(connected || needsReconnect) && (
              <Button type="button" variant="outline" disabled={saving} onClick={() => void disconnect()}>
                Disconnect
              </Button>
            )}
          </div>
          {!available.google && !available.microsoft && (
            <p className="text-xs text-neutral-500">
              Mailbox sign-in isn't switched on for this RestoreAssist yet.
            </p>
          )}
          <p className="text-xs text-neutral-500">
            RestoreAssist asks only for permission to send. It can't read your inbox.
          </p>
        </div>

        {failures.length > 0 && (
          <div className="space-y-2 border-t pt-4">
            <h3 className="text-sm font-medium text-neutral-900 dark:text-white">Emails that didn't arrive</h3>
            <ul className="space-y-1 text-sm text-neutral-600">
              {failures.map((f) => (
                <li key={`${f.kind}-${f.recordId}-${f.failedAt}`}>
                  {f.kind === "report" ? "Report" : "Invoice"} to {f.recipient}:{" "}
                  {f.reason ?? "not delivered"} ({f.failedAt.slice(0, 10)})
                </li>
              ))}
            </ul>
          </div>
        )}

        {message && <p className="text-sm text-neutral-700 dark:text-neutral-200" role="status">{message}</p>}
      </CardContent>
    </Card>
  );
}
