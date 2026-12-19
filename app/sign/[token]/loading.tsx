import { Skeleton } from "@/components/ui/skeleton";
import { RouteLoading } from "@/components/route/RouteLoading";

export default function SignLoading() {
  return (
    <RouteLoading label="Loading document" className="mx-auto max-w-2xl">
      <Skeleton className="h-8 w-64" />
      <Skeleton className="h-96 rounded-xl" />
      <Skeleton className="h-40 rounded-xl" />
      <Skeleton className="h-11 w-40 rounded-lg" />
    </RouteLoading>
  );
}
