import type { Metadata } from "next";
import { MarketingShell } from "@/components/landing/home/MarketingShell";
import { CTA_PRIMARY, FONT_DISPLAY, SECTION_EYEBROW, SECTION_TITLE } from "@/components/landing/home/motion";
import { BRAND } from "@/lib/brand";
import { OG_SHARE_IMAGE, OG_SHARE_PATH } from "@/lib/og/constants";
import manifest from "@/media.manifest.json";
import { ReportCheck, ReportCheckEntry } from "./ReportCheck";
import { PremiumHero } from "./visuals/PremiumHero";
import { MotionSection } from "./visuals/MotionSection";
import type { MediaEntry } from "./visuals/manifest";

const title = "Restoration report check";
const description = "Compare two notes from the same kitchen leak. Check your own report for readings, limits and a clear handover.";
const photos = manifest.entries.filter((entry): entry is typeof entry & MediaEntry =>
  entry.kind === "image" && ["client", "stock", "generated", "blender"].includes(entry.source),
);
const photo = photos.find((entry) => entry.src === "/landing/hero-flooded-home.avif")
  ?? photos.find((entry) => entry.src === "/landing/field-capture.avif");

export const metadata: Metadata = {
  title,
  description,
  alternates: { canonical: "/report-check" },
  openGraph: {
    type: "website", siteName: BRAND.name, locale: "en_AU", url: "/report-check",
    title, description, images: [OG_SHARE_IMAGE],
  },
  twitter: { card: "summary_large_image", title, description, images: [OG_SHARE_PATH] },
};

export default function ReportCheckPage() {
  return (
    <ReportCheckEntry>
      <MarketingShell>
        <div className="mx-auto max-w-6xl px-5 pb-20 sm:px-8">
          <PremiumHero
            eyebrow="Restoration report check"
            title="Could the next crew pick up your job?"
            lede="A kitchen pipe leaked. The note says “floor dry”. Does that include the floor under the cabinet?"
            media={photo}
            actions={<a href="#check" className={CTA_PRIMARY + " motion-reduce:transition-none"}>Check my report</a>}
          />

          <MotionSection label="comparison" className="border-t border-slate-300 py-10">
            <p className={SECTION_EYEBROW}>Fictional job · Kitchen leak · 12 May</p>
            <h2 id="comparison" className={SECTION_TITLE}>One visit, two ways to write it up</h2>
            <div className="mt-6 grid gap-4 lg:grid-cols-[2fr_3fr]">
              <article className="rounded-2xl border border-slate-300 bg-white p-6 sm:p-8">
                <h3 className="font-semibold text-slate-600">First note</h3>
                <blockquote className={`${FONT_DISPLAY} my-5 text-3xl leading-tight`}>“Kitchen floor dry. Monitor.”</blockquote>
                <p className="text-slate-700">The family might think the whole floor was checked. The next crew has no spot to retest.</p>
              </article>
              <article className="rounded-2xl bg-brand-navy p-6 text-white sm:p-8">
                <h3 className="font-semibold">Revised note</h3>
                <dl className="mt-4 space-y-4 leading-relaxed">
                  <div><dt className="font-bold">Checked</dt>
                    <dd>At 10 am, Jo used a pin meter on the exposed timber beside the sink. Point A in photo 3 read 13% moisture content. The same timber at the doorway read 12%.</dd></div>
                  <div><dt className="font-bold">Still unknown</dt>
                    <dd>The fixed cabinet blocked access. We can’t say whether the floor beneath it is dry.</dd></div>
                  <div><dt className="font-bold">Next visit</dt>
                    <dd>Jo will call the owner by 9 am on 13 May to agree on access and book a repeat check at point A.</dd></div>
                </dl>
              </article>
            </div>
          </MotionSection>
          <section aria-labelledby="equipment-check" className="border-t border-slate-300 py-10">
            <p className={SECTION_EYEBROW}>Same fictional job · Equipment log</p>
            <h2 id="equipment-check" className={SECTION_TITLE}>Can you account for every equipment day?</h2>
            <p className="mt-4 max-w-2xl text-slate-700">
              The draft lists 72 hours for one air mover in the kitchen. What does the job log show?
            </p>
            <dl className="mt-5 grid gap-4 rounded-2xl border border-slate-300 bg-white p-6 sm:grid-cols-2">
              <div>
                <dt className="font-bold">10 May, 10 am</dt>
                <dd>Jo placed air mover A1 beside the sink.</dd>
              </div>
              <div>
                <dt className="font-bold">12 May, 10 am</dt>
                <dd>Jo collected A1 from the kitchen.</dd>
              </div>
            </dl>
            <p className="mt-4 max-w-2xl text-slate-700">
              That’s 48 hours on site. Leave the extra 24 hours out of the report unless you can verify them.
              The log alone can’t tell you how long the machine ran or what to charge.
            </p>
          </section>
          <section id="check" aria-labelledby="check-heading" className="scroll-mt-24 border-t border-slate-300 pt-10">
            <p className={SECTION_EYEBROW}>Your turn</p>
            <h2 id="check-heading" className={SECTION_TITLE}>Check your last handover</h2>
            <p className="mb-6 mt-3 text-slate-700">Use a recent job or the first note above. No upload or sign-in needed. Your answers stay on this page.</p>
            <ReportCheck />
          </section>
        </div>
      </MarketingShell>
    </ReportCheckEntry>
  );
}
