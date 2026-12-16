import { Skeleton } from "@/components/ui/skeleton";
import { RouteLoading } from "@/components/route/RouteLoading";

export default function PortalLoading() {
  return (
    <RouteLoading label="Loading portal" className="mx-auto max-w-4xl">
      <Skeleton className="h-8 w-48" />
      <div className="grid gap-4 sm:grid-cols-2">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-32 rounded-xl" />
        ))}
      </div>
    </RouteLoading>
  );
}
