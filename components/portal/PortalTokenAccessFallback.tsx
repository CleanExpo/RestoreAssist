import type { BusinessContact } from "@/lib/portal/business-contact";
import type { PortalAccessResolution } from "@/lib/portal/resolve-portal-inspection";
import { PortalLinkExpired } from "@/components/portal/PortalLinkExpired";
import { PortalNotReady } from "@/components/portal/PortalNotReady";

type FallbackResolution = Exclude<
  PortalAccessResolution,
  { kind: "inspection" }
>;

export function PortalTokenAccessFallback({
  resolved,
  business,
}: {
  resolved: FallbackResolution;
  business?: BusinessContact | null;
}) {
  if (resolved.kind === "unready") {
    return <PortalNotReady business={business} />;
  }
  return <PortalLinkExpired business={business} />;
}
