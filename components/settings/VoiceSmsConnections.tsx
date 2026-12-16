"use client";

/**
 * Voice add-on — connect the business's OWN ElevenLabs and Twilio accounts.
 *
 * Saves through /api/workspace/provider-connections (encrypted per workspace)
 * and checks through /validate, which only reads the account: no message is
 * sent and nothing is spent. RestoreAssist never uses its own Twilio or
 * ElevenLabs account for a client.
 */
import { useEffect, useState } from "react";
import { Check, Loader2, RefreshCw } from "lucide-react";
import toast from "react-hot-toast";

type Provider = "ELEVENLABS" | "TWILIO";
type Conn = {
  provider: string;
  status: "ACTIVE" | "FAILED" | "DISABLED";
  lastError?: string | null;
  lastValidatedAt?: string | null;
};

const inputClass =
  "w-full rounded-lg border px-3 py-2 text-sm bg-white dark:bg-slate-900 dark:border-slate-700 focus:outline-none focus:ring-2 focus:ring-ring";

function StatusLine({ conn }: { conn: Conn | undefined }) {
  if (!conn || conn.status === "DISABLED") {
    return <p className="text-xs text-muted-foreground">Not connected</p>;
  }
  if (conn.status === "FAILED") {
    return (
      <p className="text-xs text-destructive-subtle-foreground">
        Check failed{conn.lastError ? `: ${conn.lastError}` : ""}. Re-enter the details.
      </p>
    );
  }
  // Saved but never passed a check (for example the check timed out).
  if (!conn.lastValidatedAt) {
    return <p className="text-xs text-muted-foreground">Saved, not checked yet. Click "Check account".</p>;
  }
  return (
    <p className="text-xs text-success">
      <Check size={11} className="inline mr-1" />
      Connected
    </p>
  );
}

export function VoiceSmsConnections() {
  const [conns, setConns] = useState<Conn[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [xiKey, setXiKey] = useState("");
  const [voiceId, setVoiceId] = useState("");
  const [sid, setSid] = useState("");
  const [token, setToken] = useState("");
  const [fromNumber, setFromNumber] = useState("");

  async function refresh() {
    const res = await fetch("/api/workspace/provider-connections").catch(() => null);
    if (res?.ok) {
      const json = await res.json().catch(() => null);
      setConns(json?.connections ?? []);
    }
  }
  useEffect(() => {
    void refresh();
  }, []);

  const conn = (p: Provider) => conns.find((c) => c.provider === p);
  const connected = (p: Provider) => {
    const c = conn(p);
    return Boolean(c && c.status !== "DISABLED");
  };

  // Stops all use of the account at once: no voiceovers, or no texts.
  async function disconnect(provider: Provider) {
    const name = provider === "TWILIO" ? "Twilio" : "ElevenLabs";
    if (!window.confirm(`Disconnect ${name}? ${provider === "TWILIO" ? "No more texts will be sent to clients." : "Voiceovers will stop working."}`)) return;
    setBusy(`off-${provider}`);
    try {
      const res = await fetch("/api/workspace/provider-connections", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider }),
      });
      if (!res.ok) toast.error(`${name} is still connected. Try again.`);
      else toast.success(`${name} disconnected`);
    } catch {
      toast.error(`No connection. ${name} is still connected.`);
    } finally {
      setBusy(null);
      await refresh();
    }
  }

  async function save(provider: Provider, body: Record<string, string>) {
    setBusy(`save-${provider}`);
    try {
      const res = await fetch("/api/workspace/provider-connections", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider, ...body }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        toast.error(json?.error?.message ?? json?.error ?? "Not saved. Check the details and try again.");
        return;
      }
      toast.success(provider === "TWILIO" ? "Twilio details saved" : "ElevenLabs key saved");
      if (provider === "TWILIO") setToken("");
      else setXiKey("");
      await check(provider);
    } catch {
      toast.error("No connection. Nothing was saved.");
    } finally {
      setBusy(null);
    }
  }

  async function check(provider: Provider) {
    setBusy(`check-${provider}`);
    try {
      const res = await fetch("/api/workspace/provider-connections/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.valid) toast.error(json?.errorMessage ?? "The account check failed");
      else toast.success("Account checked: it works");
    } catch {
      toast.error("No connection. The account was not checked.");
    } finally {
      setBusy(null);
      await refresh();
    }
  }

  return (
    <section className="space-y-4 rounded-xl border p-4 dark:border-slate-700" aria-labelledby="voice-sms-heading">
      <div>
        <h2 id="voice-sms-heading" className="text-base font-semibold">
          Voice and text messages: your own accounts
        </h2>
        <p className="text-sm text-muted-foreground">
          Part of the Voice add-on (A$11 a month). Your business connects its own ElevenLabs and Twilio
          accounts and pays them directly. Checking an account only reads it: no message is sent and
          nothing is charged.
        </p>
      </div>

      <div className="space-y-2">
        <h3 className="text-sm font-medium">ElevenLabs (voice)</h3>
        <StatusLine conn={conn("ELEVENLABS")} />
        <label className="block text-xs">
          API key
          <input type="password" autoComplete="off" className={inputClass} value={xiKey} onChange={(e) => setXiKey(e.target.value)} />
        </label>
        <label className="block text-xs">
          Voice ID (optional)
          <input className={inputClass} value={voiceId} onChange={(e) => setVoiceId(e.target.value)} />
        </label>
        <div className="flex gap-2">
          <button
            type="button"
            disabled={!xiKey.trim() || busy !== null}
            onClick={() => save("ELEVENLABS", { apiKey: xiKey.trim(), voiceId: voiceId.trim() })}
            className="rounded-lg bg-primary px-3 py-1.5 text-xs text-primary-foreground disabled:opacity-40"
          >
            {busy === "save-ELEVENLABS" ? <Loader2 size={12} className="animate-spin" /> : "Save"}
          </button>
          {connected("ELEVENLABS") && (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => check("ELEVENLABS")}
              className="flex items-center gap-1 rounded-lg border px-3 py-1.5 text-xs disabled:opacity-40"
            >
              <RefreshCw size={12} /> Check account
            </button>
          )}
          {connected("ELEVENLABS") && (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => disconnect("ELEVENLABS")}
              className="rounded-lg border px-3 py-1.5 text-xs text-destructive disabled:opacity-40"
            >
              {busy === "off-ELEVENLABS" ? <Loader2 size={12} className="animate-spin" /> : "Disconnect"}
            </button>
          )}
        </div>
      </div>

      <div className="space-y-2">
        <h3 className="text-sm font-medium">Twilio (text messages)</h3>
        <StatusLine conn={conn("TWILIO")} />
        <p className="text-xs text-muted-foreground">
          Find these in the Twilio Console. Once connected, your technicians can text clients "on my way", and clients
          get a text when a visit is booked, on jobs where "Text the client too" is turned on.
        </p>
        <label className="block text-xs">
          Account SID
          <input className={inputClass} placeholder="AC…" value={sid} onChange={(e) => setSid(e.target.value)} />
        </label>
        <label className="block text-xs">
          Auth Token
          <input type="password" autoComplete="off" className={inputClass} value={token} onChange={(e) => setToken(e.target.value)} />
        </label>
        <label className="block text-xs">
          Your Twilio number
          <input className={inputClass} placeholder="+61 4xx xxx xxx" value={fromNumber} onChange={(e) => setFromNumber(e.target.value)} />
        </label>
        <div className="flex gap-2">
          <button
            type="button"
            disabled={!sid.trim() || !token.trim() || !fromNumber.trim() || busy !== null}
            onClick={() => save("TWILIO", { apiKey: token.trim(), accountSid: sid.trim(), fromNumber: fromNumber.trim() })}
            className="rounded-lg bg-primary px-3 py-1.5 text-xs text-primary-foreground disabled:opacity-40"
          >
            {busy === "save-TWILIO" ? <Loader2 size={12} className="animate-spin" /> : "Save"}
          </button>
          {connected("TWILIO") && (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => check("TWILIO")}
              className="flex items-center gap-1 rounded-lg border px-3 py-1.5 text-xs disabled:opacity-40"
            >
              <RefreshCw size={12} /> Check account
            </button>
          )}
          {connected("TWILIO") && (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => disconnect("TWILIO")}
              className="rounded-lg border px-3 py-1.5 text-xs text-destructive disabled:opacity-40"
            >
              {busy === "off-TWILIO" ? <Loader2 size={12} className="animate-spin" /> : "Disconnect"}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
