import type { ReactNode } from "react";
import Link from "next/link";
import { splitPortalPathLinks } from "@/lib/portal/concierge/portal-path-links";

/**
 * Plain text with inline links for approved /portal/* paths only.
 */
export function ConciergeMessageContent({ text }: { text: string }) {
  const segments = splitPortalPathLinks(text);
  const nodes: ReactNode[] = [];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg.type === "text") {
      nodes.push(seg.value);
    } else {
      nodes.push(
        <Link
          key={`${seg.href}-${i}`}
          href={seg.href}
          className="font-medium text-brand-harbour-300 underline underline-offset-2 hover:text-brand-harbour-200"
        >
          {seg.label}
        </Link>,
      );
    }
  }

  return <>{nodes}</>;
}