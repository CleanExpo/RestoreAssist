import type { Metadata } from "next";
import Link from "next/link";
import { MarketingShell } from "@/components/landing/home";
import { CONTAINER } from "@/components/landing/home/motion";
import { FaqPageSchema } from "@/components/seo/JsonLd";
import { PUBLIC_FAQS } from "@/lib/agent/public-faq";
import { PUBLIC_POSTAL_ADDRESS } from "@/lib/agent/public-postal-address";
import { absoluteTrialUrl, TRIAL_ENTRY_PATH } from "@/lib/agent/trial-link";

export const metadata: Metadata = {
  title: "FAQ — RestoreAssist",
  description:
    "Answers for Australian and New Zealand restoration businesses about the RestoreAssist free trial, pricing, inspections and reports.",
  alternates: { canonical: "/faq" },
  robots: { index: true, follow: true },
};

export default function FaqPage() {
  return (
    <MarketingShell>
      <FaqPageSchema items={PUBLIC_FAQS} />
      <div className="border-b border-slate-200/90 bg-[#F3F5F7]">
        <div className={`${CONTAINER} py-14 sm:py-16`}>
          <h1 className="font-[family-name:var(--font-landing-display)] text-3xl font-semibold tracking-tight text-brand-navy sm:text-4xl">
            Frequently asked questions
          </h1>
          <p className="mt-4 max-w-2xl text-base leading-relaxed text-slate-600">
            Straight answers for restoration teams in Australia and New Zealand.
            The free trial starts at{" "}
            <Link
              href={TRIAL_ENTRY_PATH}
              className="text-brand-harbour underline-offset-2 hover:underline"
            >
              {absoluteTrialUrl()}
            </Link>
            .
          </p>
          <div className="mt-12 space-y-10">
            {PUBLIC_FAQS.map((item) => (
              <section key={item.q}>
                <h2 className="font-[family-name:var(--font-landing-display)] text-lg font-semibold tracking-tight text-brand-navy">
                  {item.q}
                </h2>
                <p className="mt-2 max-w-3xl text-sm leading-relaxed text-slate-600">
                  {item.a}
                </p>
              </section>
            ))}
          </div>
          <p className="mt-14 text-sm text-slate-600">
            Business address: {PUBLIC_POSTAL_ADDRESS.line}
          </p>
        </div>
      </div>
    </MarketingShell>
  );
}
