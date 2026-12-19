"use client";

/**
 * Voice add-on — connect the business's OWN ElevenLabs and Twilio accounts.
 *
 * Saves through /api/workspace/provider-connections (encrypted per workspace)
 * and checks through /validate, which only reads the account: no message is
 * sent and nothing is spent. RestoreAssist never uses its own Twilio or
 * ElevenLabs account for a client.
 */
import { useEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import { RAIcon } from "@/components/brand/RAIcon";

type Provider = "ELEVENLABS" | "TWILIO";
type Conn = {
  provider: string;
  status: "ACTIVE" | "FAILED" | "DISABLED";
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
        The last check failed. Click 'Check account' to see why.
      </p>
    );
  }
  // Saved but never passed a check (for example the check timed out).
  if (!conn.lastValidatedAt) {
    return <p className="text-xs text-muted-foreground">Saved, not checked yet. Click "Check account".</p>;
  }
  return (
    <p className="text-xs text-success">
      <RAIcon name="success" size={12} decorative className="mr-1" />
      Connected
    </p>
  );
}

export function VoiceSmsConnections() {
  const [conns, setConns] = useState<Conn[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [xiKey, setXiKey] = useState("");
  const [voiceId, setVoiceId] = useState("");
  const [sid, setSid] = useState("");
  const [token, setToken] = useState("");
  const [fromNumber, setFromNumber] = useState("");

  const lastRefresh = useRef(0);

  async function refresh() {
    const mine = ++lastRefresh.current;
    const res = await fetch("/api/workspace/provider-connections").catch(() => null);
    const json = res?.ok ? await res.json().catch(() => null) : null;
    // A newer refresh has started: this answer is out of date.
    if (mine !== lastRefresh.current) return;
    // A failed load is not "no accounts": keep what was shown and say so.
    setLoadFailed(!Array.isArray(json?.connections));
    if (Array.isArray(json?.connections)) setConns(json.connections);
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
      // The reply was lost, not necessarily the disconnect: refresh() shows what is stored.
      toast.error(`We could not confirm that ${name} was disconnected. Check the status, then try again.`);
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
      // The reply was lost, not necessarily the save: show what is stored now.
      toast.error("We lost the connection, so we can't tell if that saved. Check the status, then try again.");
      await refresh();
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
      // A restricted ElevenLabs key can be accepted and still be refused speech.
      else toast.success(provider === "TWILIO" ? "Account checked: it works" : "ElevenLabs accepted the key");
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

      {loadFailed && (
        <p role="alert" className="text-sm text-destructive-subtle-foreground">
          We couldn't load your connected accounts, so the status below may be wrong. Refresh the page.
        </p>
      )}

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
            {busy === "save-ELEVENLABS" ? "Saving…" : "Save"}
          </button>
          {connected("ELEVENLABS") && (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => check("ELEVENLABS")}
              className="flex items-center gap-1 rounded-lg border px-3 py-1.5 text-xs disabled:opacity-40"
            >
              {busy === "check-ELEVENLABS" ? "Checking…" : "Check account"}
            </button>
          )}
          {connected("ELEVENLABS") && (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => disconnect("ELEVENLABS")}
              className="rounded-lg border px-3 py-1.5 text-xs text-destructive disabled:opacity-40"
            >
              {busy === "off-ELEVENLABS" ? "Disconnecting…" : "Disconnect"}
            </button>
          )}
        </div>
      </div>

      <div className="space-y-2">
        <h3 className="text-sm font-medium">Twilio (text messages)</h3>
        <StatusLine conn={conn("TWILIO")} />
        <p className="text-xs text-muted-foreground">
          Find these in the Twilio Console. Once connected, technicians can send an "On my way"
          text to the linked client on jobs where "Text the client too" is turned on.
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
            {busy === "save-TWILIO" ? "Saving…" : "Save"}
          </button>
          {connected("TWILIO") && (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => check("TWILIO")}
              className="flex items-center gap-1 rounded-lg border px-3 py-1.5 text-xs disabled:opacity-40"
            >
              {busy === "check-TWILIO" ? "Checking…" : "Check account"}
            </button>
          )}
          {connected("TWILIO") && (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => disconnect("TWILIO")}
              className="rounded-lg border px-3 py-1.5 text-xs text-destructive disabled:opacity-40"
            >
              {busy === "off-TWILIO" ? "Disconnecting…" : "Disconnect"}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
