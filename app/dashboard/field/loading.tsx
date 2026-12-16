import { Skeleton } from "@/components/ui/skeleton";
import { RouteLoading } from "@/components/route/RouteLoading";

export default function FieldLoading() {
  return (
    <RouteLoading label="Loading field jobs">
      <div className="flex items-center justify-between">
        <Skeleton className="h-8 w-40" />
        
      </div>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {Array.from({ length: 6 }).map((_, i) => (
          <Skeleton key={i} className="h-36 rounded-xl" />
        ))}
      </div>
    </RouteLoading>
  );
}
