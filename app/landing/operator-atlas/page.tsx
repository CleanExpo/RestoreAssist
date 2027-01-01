"use client";

import { outfit, jakarta } from "@/app/fonts/landing";
import { MarketingChoicePanel } from "@/components/landing/home/MarketingChoicePanel";
import { LandingNav, LandingFooter } from "@/components/landing/home";
import { OperatorAtlasLanding } from "@/components/landing/concepts/operator-atlas/OperatorAtlasLanding";

export default function OperatorAtlasPage() {
  return (
    <div
      className={`${outfit.variable} ${jakarta.variable} ${jakarta.className} min-h-screen bg-[#FAFBFC] text-brand-navy antialiased [text-rendering:optimizeLegibility]`}
    >
      <LandingNav />
      <main id="main-content">
        <OperatorAtlasLanding />
      </main>
      <MarketingChoicePanel />
      <LandingFooter />
    </div>
  );
}
