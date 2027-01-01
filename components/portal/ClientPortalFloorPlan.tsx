"use client";

import { useState } from "react";
import {
  clientPortalPanelPadding,
  clientPortalPrimaryLink,
} from "@/lib/portal/client-portal-theme";
import { CLIENT_PLAN_CONSENT_STATEMENT } from "@/lib/property/client-plan";

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/**
 * Homeowner shares a floor plan they hold (address to layout, 17/12/2026).
 * The plan goes to the restorer for review only, with the homeowner's consent
 * recorded word for word.
 */
export function ClientPortalFloorPlan({ token }: { token: string }) {
  const [image, setImage] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    setImage(file ? await readAsDataUrl(file) : null);
  }

  async function submit() {
    setBusy(true);
    setMessage("");
    try {
      const res = await fetch(`/api/portal/${token}/floor-plan`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ image, name, consent }),
      });
      if (!res.ok) throw new Error("failed");
      setImage(null);
      setConsent(false);
      setMessage("Thanks. Your plan has been sent to your restorer.");
    } catch {
      setMessage("Couldn't send that. Check the file is a photo or PNG of the plan, and retry.");
    } finally {
      setBusy(false);
    }
  }

  const canSend = !busy && image !== null && consent && name.trim().length >= 2;

  return (
    <section className={`${clientPortalPanelPadding} space-y-3`}>
      <div>
        <h2 className="text-sm font-semibold text-white/95">
          Have a floor plan of your home?
        </h2>
        <p className="text-xs text-slate-400">
          If you have a plan, for example from when you bought or built the
          home, you can share it here. It helps your restorer draw up the rooms.
        </p>
      </div>

      <label
        htmlFor="plan-file"
        className="inline-flex min-h-11 cursor-pointer items-center rounded-lg border border-brand-harbour-400/30 bg-brand-harbour-500/10 px-4 text-sm font-medium text-brand-harbour-100 hover:bg-brand-harbour-500/20"
      >
        Choose plan image
      </label>
      <input
        id="plan-file"
        type="file"
        accept="image/png,image/jpeg,image/webp"
        onChange={onFile}
        aria-label="Choose plan image"
        className="sr-only"
      />
      {image && <p className="text-xs text-slate-400">Plan ready to send</p>}

      <input
        type="text"
        aria-label="Your name"
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="Your name"
        maxLength={120}
        className="w-full rounded-lg border border-white/10 bg-slate-950/50 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-1 focus:ring-brand-harbour-400/50"
      />

      <label className="flex items-start gap-2 text-xs text-slate-300">
        <input
          type="checkbox"
          checked={consent}
          onChange={(e) => setConsent(e.target.checked)}
          className="mt-0.5"
        />
        <span>{CLIENT_PLAN_CONSENT_STATEMENT}</span>
      </label>

      <button
        type="button"
        onClick={submit}
        disabled={!canSend}
        className={`${clientPortalPrimaryLink} disabled:opacity-40`}
      >
        {busy ? "Sending…" : "Send plan to my restorer"}
      </button>

      {message && (
        <p role="status" className="text-xs text-slate-300">
          {message}
        </p>
      )}
    </section>
  );
}
