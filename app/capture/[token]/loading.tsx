import { Skeleton } from "@/components/ui/skeleton";
import { RouteLoading } from "@/components/route/RouteLoading";

export default function CaptureLoading() {
  return (
    <RouteLoading label="Loading capture form" className="mx-auto max-w-xl">
      <Skeleton className="h-8 w-56" />
      <Skeleton className="h-12 rounded-lg" />
      <div className="grid grid-cols-3 gap-3">
        {Array.from({ length: 6 }).map((_, i) => (
          <Skeleton key={i} className="aspect-square rounded-xl" />
        ))}
      </div>
      <Skeleton className="h-11 w-full rounded-lg" />
    </RouteLoading>
  );
}
