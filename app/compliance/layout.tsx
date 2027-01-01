import { headers } from "next/headers";

import { ShellPlatformProvider } from "@/components/capacitor/ShellPlatformProvider";
import { MarketingShell } from "@/components/landing/home/MarketingShell";
import { isIosShellUserAgent } from "@/lib/capacitor";
import { Metadata } from "next";
import { OG_SHARE_IMAGE } from "@/lib/og/constants";

export const metadata: Metadata = {
  // RA-7665: alignment, not certification. Founder ruling R3 (21/12/2026):
  // customer pages name the Australian adoption, AS-IICRC S500:2025.
  title: "Restoration Reports Aligned to AS-IICRC S500:2025 | RestoreAssist",
  description:
    "How RestoreAssist maps to AS-IICRC S500:2025, the Australian standard for professional water damage restoration. A field-by-field reference for Australian restoration contractors, written so the documentation you produce stands up when an assessor reviews it.",
  keywords: [
    "AS-IICRC S500 2025 alignment",
    "water damage restoration Australia",
    "S500 aligned reports",
    "restoration software IICRC",
    "insurance restoration documentation",
    "ANSI/IICRC S500",
  ],
  openGraph: {
    title: "AS-IICRC S500:2025 Alignment in RestoreAssist",
    description:
      "Field-by-field mapping of AS-IICRC S500:2025 requirements to RestoreAssist features. For Australian restoration contractors.",
    type: "website",
    images: [
      OG_SHARE_IMAGE,
    ],
  },
  alternates: { canonical: "/compliance" },
};

// App Review 3.1.1 — this segment renders a BillingGate, so the platform must
// be resolved on the SERVER (the iOS shell loads server-rendered HTML). Scoped
// here rather than in the root layout so only the segments that actually gate
// billing opt out of static rendering.
export default async function ComplianceLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const isIosShell = isIosShellUserAgent((await headers()).get("user-agent"));
  return (
    <ShellPlatformProvider isIosShell={isIosShell}>
      <MarketingShell>{children}</MarketingShell>
    </ShellPlatformProvider>
  );
}
