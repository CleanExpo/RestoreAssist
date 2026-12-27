"use client";

import { useEffect, useState } from "react";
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

  useEffect(() => {
    const refresh = () => {
      const current = syncMarketing(document, location, false);
      setChoice(current);
      if (current !== "allow") {
        setFailed(marketingIsOff(document) ? null : "decline");
      } else {
        // A partial withdrawal can leave only the permission cookie.
        const confirmed = signupAttribution({ get: () => document.cookie }) !== null;
        setFailed((previous) => {
          if (previous === "decline") return previous;
          return confirmed ? null : previous ?? "decline";
        });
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
      <div className="mt-3 flex flex-wrap gap-3">
        <Button type="button" variant="outline" size="touch" disabled={choice === "checking"} onClick={() => choose("decline")}>
          {choice === "allow" ? "Withdraw consent" : "Decline"}
        </Button>
        <Button type="button" variant="outline" size="touch" disabled={choice === "checking"} onClick={() => choose("allow")}>
          Allow marketing cookies
        </Button>
      </div>
      <p role="status" className="mt-2">
        {choice === "checking"
          ? "Checking your marketing cookie settings…"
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
