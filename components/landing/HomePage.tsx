"use client";

import { useEffect } from "react";
import { outfit, jakarta } from "@/app/fonts/landing";
import { isCapacitorIOS } from "@/lib/capacitor";
import { MarketingChoicePanel } from "./home/MarketingChoicePanel";
import { LandingNav, LandingFooter } from "@/components/landing/home";
import { ClaimFolioLanding } from "@/components/landing/concepts/claim-folio/ClaimFolioLanding";

/**
 * Marketing home — Claim Spine (client-approved).
 * Diagonal paper cut · field photography · navy + steel · operator-first.
 * No dark SaaS chrome. No AI product theatre.
 */
export default function HomePage() {
  // Apple 3.1.1: proxy.ts sends the iOS shell from "/" to /login by its
  // user-agent token. Older shells send no token, so catch them here.
  useEffect(() => {
    if (isCapacitorIOS()) window.location.replace("/login");
  }, []);

  return (
    <div
      className={`${outfit.variable} ${jakarta.variable} ${jakarta.className} min-h-screen bg-[#F0F3F6] text-brand-navy antialiased [text-rendering:optimizeLegibility]`}
    >
      <LandingNav />
      <main id="main-content">
        <ClaimFolioLanding />
      </main>
      <MarketingChoicePanel />
      <LandingFooter />
    </div>
  );
}
