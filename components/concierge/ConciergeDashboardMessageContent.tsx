import type { ReactNode } from "react";
import Link from "next/link";
import { splitDashboardPathLinks } from "@/lib/concierge/dashboard-path-links";

export function ConciergeDashboardMessageContent({ text }: { text: string }) {
  const segments = splitDashboardPathLinks(text);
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
          className="font-medium text-primary underline underline-offset-2 hover:text-primary/90"
        >
          {seg.label}
        </Link>,
      );
    }
  }

  return <>{nodes}</>;
}