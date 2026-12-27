"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  marketingIsOff,
  signupAttribution,
  syncMarketing,
  setMarketing,
  type MarketingChoice,
} from "@/lib/analytics/attribution";

export function MarketingChoicePanel() {
  const [choice, setChoice] = useState<MarketingChoice | "checking">("checking");
  const [failed, setFailed] = useState<"allow" | "decline" | null>(null);

  const unsuccessfulWithdrawal = useRef(false);

  useEffect(() => {
    const refresh = () => {
      const current = syncMarketing(document, location, false);
      setChoice(current);
      if (marketingIsOff(document)) {
        unsuccessfulWithdrawal.current = false;
        setFailed((previous) => current === "unset" && previous === "allow" ? previous : null);
      } else if (unsuccessfulWithdrawal.current) {
        setFailed("decline");
      } else if (current === "allow" && signupAttribution({ get: () => document.cookie })) {
        setFailed(null);
      } else {
        setFailed((previous) => previous === "allow" ? previous : "decline");
      }
    };
    queueMicrotask(refresh);
    window.addEventListener("pageshow", refresh);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("pageshow", refresh);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);

  function choose(next: "allow" | "decline") {
    const saved = setMarketing(document, location, next);
    setChoice(syncMarketing(document, location));
    unsuccessfulWithdrawal.current = next === "decline" && !marketingIsOff(document);
    setFailed(saved === next ? null : next);
  }

  return (
    <section
      aria-label="Marketing cookies"
      className="mx-auto max-w-4xl px-6 py-8 text-sm text-brand-navy"
    >
      <h2 className="text-base font-semibold">Marketing cookies</h2>
      <p className="mt-2 max-w-prose leading-relaxed">
        May we remember which campaign brought you here and link it to your
        signup? We use a cookie for up to 90 days. You can use RestoreAssist
        either way and change your choice here at any time.
      </p>
      {/* Keep the floating chat control clear of the consent buttons. */}
      <div className="mr-[72px] mt-3 grid max-w-md grid-cols-1 gap-3 sm:mr-0 sm:grid-cols-2 [@media(scripting:none)]:hidden">
        <Button type="button" variant="outline" size="touch" className="h-auto min-h-11 whitespace-normal" disabled={choice === "checking"} onClick={() => choose("decline")}>
          <span className="grid">
            <span aria-hidden="true" className="invisible col-start-1 row-start-1">Withdraw consent</span>
            <span className="col-start-1 row-start-1">{choice === "allow" ? "Withdraw consent" : "Decline"}</span>
          </span>
        </Button>
        <Button type="button" variant="outline" size="touch" className="h-auto min-h-11 whitespace-normal" disabled={choice === "checking"} onClick={() => choose("allow")}>
          Allow marketing cookies
        </Button>
      </div>
      <noscript><p className="mt-2">JavaScript is required to change this choice here. Clear this site’s cookies in your browser to withdraw permission without JavaScript.</p></noscript>
      <p role="status" className="mt-2 [@media(scripting:none)]:hidden">
        {choice === "checking"
          ? "You can change your choice once the page loads."
          : failed === "allow"
          ? "We couldn’t confirm your opt-in. Check your browser’s cookie settings and try again."
          : failed === "decline"
          ? "We couldn’t confirm your settings. Clear site cookies in your browser to turn off marketing."
          : choice === "allow"
            ? "Marketing cookies are on."
            : choice === "decline"
              ? "You declined marketing cookies. They are off."
              : "Marketing cookies are off."}
      </p>
    </section>
  );
}
