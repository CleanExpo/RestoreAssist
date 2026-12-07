import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Claim Spine (alias) — RestoreAssist",
  description:
    "Alias of the live Claim Spine homepage. Canonical URL is /.",
  // noindex and no canonical: pointing a noindex page's canonical at the home
  // page sends search engines two contradictory signals.
  robots: { index: false, follow: false },
};

export default function ClaimFolioLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
