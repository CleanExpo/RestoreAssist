import { Skeleton } from "@/components/ui/skeleton";
import { RouteLoading } from "@/components/route/RouteLoading";

export default function PortalReportLoading() {
  return (
    <RouteLoading label="Loading your report" className="mx-auto max-w-3xl">
      <Skeleton className="h-8 w-56" />
      <Skeleton className="h-24 rounded-xl" />
      <div className="grid gap-4 sm:grid-cols-2">
        <Skeleton className="h-40 rounded-xl" />
        <Skeleton className="h-40 rounded-xl" />
      </div>
      <Skeleton className="h-48 rounded-xl" />
    </RouteLoading>
  );
}
