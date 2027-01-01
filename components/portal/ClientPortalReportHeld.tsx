import { RAIcon } from "@/components/brand/RAIcon";
import {
  clientPortalPanelPadding,
  clientPortalPrimaryLink,
} from "@/lib/portal/client-portal-theme";

/**
 * The report is finished but the business releases it once payment is
 * received (founder ruling 17/12/2026). Plain words, and a pay link when the
 * job has an open invoice the client can pay online.
 */
export function ClientPortalReportHeld({
  message,
  payUrl,
}: {
  message: string;
  payUrl: string | null;
}) {
  return (
    <section
      className={`${clientPortalPanelPadding} flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between`}
      aria-labelledby="portal-report-held-heading"
    >
      <div className="flex items-start gap-3">
        <RAIcon name="invoice" decorative className="mt-0.5 h-5 w-5 shrink-0" />
        <div>
          <h2 id="portal-report-held-heading" className="text-sm font-semibold text-white/90">
            Your report is finished
          </h2>
          <p className="mt-0.5 text-xs text-slate-400">{message}</p>
        </div>
      </div>
      {payUrl && (
        <a href={payUrl} className={clientPortalPrimaryLink}>
          Pay now
        </a>
      )}
    </section>
  );
}
