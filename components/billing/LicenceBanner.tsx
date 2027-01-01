import { getLicenceStatus, isLicenceEnforcedNow } from "@/lib/licence/licence";

/**
 * The reminder a client's own server shows while its licence is in grace or
 * read-only (docs/operations/self-host-install.md, "Your licence"). Server-rendered by the
 * dashboard layout. Nothing on the shared deployment or on a paid-up licence.
 */
export function LicenceBanner() {
  if (!isLicenceEnforcedNow()) return null;
  const { state, message } = getLicenceStatus();
  if (state === "valid") return null;
  return (
    <div
      role="status"
      data-testid="licence-banner"
      className="border-b border-brand-bronze/40 bg-brand-deep px-4 py-2 text-sm text-slate-100"
    >
      <p className="container mx-auto">{message}</p>
    </div>
  );
}
