import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

interface RouteLoadingProps {
  /** Screen-reader label, e.g. "Loading leads". */
  label: string;
  className?: string;
  children: ReactNode;
}

/**
 * Accessible wrapper for loading.tsx skeletons: announces a busy region to
 * assistive tech and stops the pulse for users who prefer reduced motion.
 * Compose with `Skeleton` from components/ui/skeleton.
 */
export function RouteLoading({ label, className, children }: RouteLoadingProps) {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-live="polite"
      className={cn(
        "space-y-6 p-6 motion-reduce:[&_[data-slot=skeleton]]:animate-none",
        className,
      )}
    >
      <span className="sr-only">{label}</span>
      {children}
    </div>
  );
}
