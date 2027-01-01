/**
 * RA-9214: who may read the stored plan columns.
 *
 * On a client's own server subscriptionStatus, trialEndsAt and lifetimeAccess
 * mean nothing; the signed licence is the plan (lib/billing/effective-plan.ts).
 * A file that judges access from the columns itself would end a licensed copy
 * on day 15, or let a client edit their own database to switch it back on.
 *
 * Every file that names a column must go through the owner of the rule, or be
 * listed here with the reason it does not need to.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const COLUMN = /\b(subscriptionStatus|trialEndsAt|lifetimeAccess)\b/;
/** Calling any of these means the answer comes from effectivePlan. */
const OWNER =
  /\b(effectivePlan|getEffectiveSubscription(?:For\w+)?|hasActiveSubscription|requireActiveSubscription|mayExport|isLicenceEnforcedNow)\(/;

const SIGN_UP = "writes the row for a new account; never decides access";
const STRIPE = "Stripe checkout or its webhooks: shared deployment only";
const STAFF = "RestoreAssist's own staff screens or reports, not a client's access";
const PROGRAMME =
  "RestoreAssist's own Founding Trial programme, which only its staff can put a business on: shared deployment only";
const SHOWN = "draws the status /api/user/profile or /api/user/trial-status answers, which is the effective one";
const PURE = "pure rule or wording; its callers pass the effective plan or run on the shared deployment only";

const REASONS: Record<string, string> = {
  "app/api/auth/google-signin/route.ts": SIGN_UP,
  "app/api/auth/native-token-exchange/route.ts": SIGN_UP,
  "app/api/auth/register/route.ts": SIGN_UP,
  "app/api/invites/[token]/route.ts": "clears the columns for an invited member; never decides access",
  "app/api/test/seed-trial-user/route.ts": "test helper, never reached by a client",
  "lib/auth.ts": "copies the columns into the session; proxy.ts is the only reader and skips own servers",
  "lib/email/founder-signup-alert.ts": "prints the trial end in RestoreAssist's own alert email",

  "app/api/addons/checkout/route.ts": STRIPE,
  "app/api/check-active-subscription/route.ts": STRIPE,
  "app/api/checkout-lifetime/route.ts": STRIPE,
  "app/api/create-checkout-session/route.ts": STRIPE,
  "app/api/reactivate-subscription/route.ts": STRIPE,
  "app/api/verify-subscription/route.ts": STRIPE,
  "app/api/webhooks/stripe/route.ts": STRIPE,
  "lib/billing/fulfill-one-time.ts": STRIPE,
  "lib/billing/fulfill-recurring-addon.ts": STRIPE,
  "lib/billing/stripe-status.ts": STRIPE,
  "lib/billing/subscription-notice.ts": STRIPE,
  "lib/billing/subscription-takes-account.ts": STRIPE,
  "lib/cron/reconcile-stripe.ts": STRIPE,

  "app/api/admin/blocked-customers/route.ts": STAFF,
  "app/api/admin/business-metrics/route.ts": STAFF,
  "app/api/admin/stats/route.ts": STAFF,
  "app/api/admin/users/route.ts": STAFF,
  "app/api/analytics/billing-overview/route.ts": STAFF,
  "app/api/margot/hermes-proxy/route.ts": STAFF,
  "app/api/webhooks/github/route.ts": STAFF,
  "app/dashboard/admin/blocked-customers/page.tsx": STAFF,
  "app/dashboard/admin/founding-trial/page.tsx": STAFF,
  "app/dashboard/admin/users/page.tsx": STAFF,
  "lib/billing/founding-trial-grant.ts": STAFF,

  "app/trial-feedback/page.tsx": PROGRAMME,
  "lib/founding-trial/cohort.ts": PROGRAMME,
  "lib/founding-trial/enrolment.ts": PROGRAMME,
  "lib/founding-trial/planning.ts": PROGRAMME,
  "lib/founding-trial/programme.ts": PROGRAMME,
  "lib/founding-trial/records.ts": PROGRAMME,

  "app/billing/success/page.tsx": SHOWN,
  "app/billing/upgrade/page.tsx": SHOWN,
  "app/dashboard/DashboardShell.tsx": SHOWN,
  "app/dashboard/credits/page.tsx": SHOWN,
  "app/dashboard/reports/new/page.tsx": SHOWN,
  "app/dashboard/settings/page.tsx": SHOWN,
  "app/dashboard/subscription/page.tsx": SHOWN,
  "app/dashboard/success/page.tsx": SHOWN,
  "components/InitialDataEntryForm.tsx": SHOWN,
  "components/PricingConfiguration.tsx": SHOWN,
  "components/ReportWorkflow.tsx": SHOWN,
  "components/TrialBanner.tsx": SHOWN,
  "components/UpgradeBanner.tsx": SHOWN,
  "components/billing/PaidPlanFeatureNotice.tsx": SHOWN,
  "components/billing/TrialCountdownBanner.tsx": SHOWN,
  "components/initial-data-entry/types.ts": SHOWN,
  "components/pricing/TierComparison.tsx": SHOWN,
  "components/reports/ReportDetailHonestyPanel.tsx": SHOWN,

  "lib/billing/addon-access.ts": PURE,
  "lib/billing/addon-preview.ts": PURE,
  "lib/billing/paid-base-plan-copy.ts": PURE,
  "lib/billing/trial-expired-pay-route.ts": PURE,
  "lib/billing/trial-full-plan.ts": PURE,
  "lib/env-check.ts": PURE,
  "lib/pricing.ts": PURE,
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : sources(full);
    return /(?<!\.test)\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

const readers = [
  ...["app", "lib", "components"].flatMap((dir) => sources(join(ROOT, dir))),
  join(ROOT, "proxy.ts"),
]
  .map((file) => ({
    file: relative(ROOT, file).split(sep).join("/"),
    source: readFileSync(file, "utf8"),
  }))
  .filter((f) => COLUMN.test(f.source));

describe("stored plan columns", () => {
  it("finds the readers (a walk that found nothing would pass everything)", () => {
    expect(readers.length).toBeGreaterThan(60);
  });

  it("every reader asks the owner of the plan, or has a reason", () => {
    const unexplained = readers
      .filter((f) => !OWNER.test(f.source) && !(f.file in REASONS))
      .map((f) => f.file);
    expect(
      unexplained,
      "use effectivePlan or getEffectiveSubscription, or give the reason in REASONS",
    ).toEqual([]);
  });

  it("every reason names a file that still reads a column without the owner", () => {
    const direct = new Set(readers.filter((f) => !OWNER.test(f.source)).map((f) => f.file));
    expect(Object.keys(REASONS).filter((file) => !direct.has(file))).toEqual([]);
  });

  it("nothing else repeats the lifetime mapping the owner makes", () => {
    const copies = readers
      .filter((f) => f.file !== "lib/billing/effective-plan.ts")
      .filter((f) => /lifetimeAccess\s*\?\s*"(ACTIVE|LIFETIME|Lifetime)"/.test(f.source))
      .map((f) => f.file);
    // Staff-only page, see REASONS.
    expect(copies).toEqual(["app/api/margot/hermes-proxy/route.ts"]);
  });
});
