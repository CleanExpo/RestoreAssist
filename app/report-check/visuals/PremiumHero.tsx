// RestoreAssist photo layout based on the Unite-Group PremiumHero at 6d119c31f914.
import type { ReactNode } from "react";
import { FONT_DISPLAY, SECTION_EYEBROW } from "@/components/landing/home/motion";
import { PremiumImage } from "./PremiumImage";
import type { MediaEntry } from "./manifest";

type Props = { eyebrow: string; title: string; lede: string; actions: ReactNode; media?: MediaEntry };

export function PremiumHero({ eyebrow, title, lede, actions, media }: Props) {
  return (
    <header data-pv-hero className="grid items-center gap-8 py-10 lg:grid-cols-2 lg:py-16">
      <div>
        <p className={SECTION_EYEBROW}>{eyebrow}</p>
        <h1 className={FONT_DISPLAY + " mt-4 text-4xl font-semibold leading-[1.05] tracking-tight sm:text-5xl lg:text-6xl"}>
          {title}
        </h1>
        <p className="mb-6 mt-5 max-w-lg text-lg leading-relaxed text-slate-700">{lede}</p>
        {actions}
      </div>
      {media && <PremiumImage media={media} hero sizes="(min-width: 1024px) 520px, 100vw"
        className="aspect-[16/10] w-full rounded-2xl [&_img]:h-full [&_img]:w-full" />}
    </header>
  );
}
