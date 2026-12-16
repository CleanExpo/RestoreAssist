import { Skeleton } from "@/components/ui/skeleton";
import { RouteLoading } from "@/components/route/RouteLoading";

export default function CompletenessInboxLoading() {
  return (
    <RouteLoading label="Loading completeness inbox">
      <div className="flex items-center justify-between">
        <Skeleton className="h-8 w-40" />
        
      </div>
      <div className="space-y-3">
        {Array.from({ length: 7 }).map((_, i) => (
          <Skeleton key={i} className="h-16 rounded-xl" />
        ))}
      </div>
    </RouteLoading>
  );
}
