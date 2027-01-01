"use client";

import { outfit, jakarta } from "@/app/fonts/landing";
import { MarketingChoicePanel } from "@/components/landing/home/MarketingChoicePanel";
import { LandingNav, LandingFooter } from "@/components/landing/home";
import { ClaimFolioLanding } from "@/components/landing/concepts/claim-folio/ClaimFolioLanding";

/**
 * Alias of the live Claim Spine homepage at `/`.
 * Kept so prior review links continue to work.
 */
export default function ClaimFolioPage() {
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
