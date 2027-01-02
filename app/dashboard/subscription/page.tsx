"use client";

import { planStatusForLocks } from "@/lib/billing/paid-base-plan-copy";
import { apiErrorMessage } from "@/lib/api-error-message";
import { standardCite } from "@/lib/nir-standards-mapping";
import { useState, useEffect, useRef } from "react";
import {
  Check,
  Calendar,
  CreditCard,
  Download,
  AlertCircle,
  CheckCircle,
  Star,
  Zap,
  Shield,
  Users,
  Clock,
  Award,
  RefreshCw,
} from "lucide-react";
import { PRICING_CONFIG, type PricingPlan } from "@/lib/pricing";
import { Skeleton } from "@/components/ui/skeleton";
import { amountFromStripe } from "@/lib/billing/stripe-amount";
import { subscriptionChanged } from "@/lib/billing/subscription-changed";
import toast from "react-hot-toast";
import { notifyError } from "@/lib/notify";
import { CancelSubscriptionDialog } from "@/components/billing/CancelSubscriptionDialog";
import BillingGate from "@/components/capacitor/BillingGate";
import Link from "next/link";
import { DashboardListPageHeader } from "@/app/dashboard/components/DashboardListPageHeader";
import { SimpleDashboardPageFrame } from "@/app/dashboard/components/SimpleDashboardPageFrame";
import { workspaceHubLinks } from "@/lib/dashboard/workspace-secondary-links";
import { PaidPlanFeatureNotice } from "@/components/billing/PaidPlanFeatureNotice";

interface Subscription {
  id: string | null;
  status: string;
  /** Null when Stripe has not given the date. */
  currentPeriodStart: number | null;
  currentPeriodEnd: number | null;
  /** Null when Stripe couldn't be asked. */
  cancelAtPeriodEnd: boolean | null;
  /** The day it ends, when it was told to. Null when Stripe has not given it. */
  endsAt?: number | null;
  /** For lifetime access: the plan still being charged beside it, if any. Null when unknown. */
  alsoCharged?: { id: string | null } | null;
  plan: {
    name: string;
    /** Null when the price isn't known. */
    amount: number | null;
    currency: string;
    interval: string;
  };
}

interface ActiveAddon {
  sku: string;
  name: string;
  amount: number;
  currency: string;
  interval: "month" | "year";
}

function SubscriptionPageContent() {
  const [subscription, setSubscription] = useState<Subscription | null>(null);
  const [loading, setLoading] = useState(true);
  const [canceling, _setCanceling] = useState(false);
  // RA-1252: status-aware hero copy when there's no Stripe subscription
  const [userStatus, setUserStatus] = useState<{
    subscriptionStatus?: string;
    basePlanIncluded?: boolean;
    creditsRemaining?: number;
    trialEndsAt?: string | null;
    /** Monthly report allowance of the account's plan (profile.planReportAllowance). */
    reportAllowance?: number;
  } | null>(null);
  const [openingPortal, setOpeningPortal] = useState(false);
  const [showCancelDialog, setShowCancelDialog] = useState(false);
  const [reactivating, setReactivating] = useState(false);
  const [pricingLoading, setPricingLoading] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [checking, setChecking] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadSucceeded, setLoadSucceeded] = useState(false);
  const [activeAddons, setActiveAddons] = useState<ActiveAddon[]>([]);
  const [packsUnknown, setPacksUnknown] = useState(false);

  // Only the answer to the newest request is shown. An older one can come back
  // later, and says what was so before.
  const newestRequest = useRef(0);
  /** The same for the packs and the profile, which are asked for on their own. */
  const newestPacks = useRef(0);
  const newestProfile = useRef(0);

  // RA-1252: load user status for status-specific copy when Stripe sub is null
  const fetchProfile = async () => {
    const request = ++newestProfile.current;
    try {
      const response = await fetch("/api/user/profile");
      const data = response.ok ? await response.json() : null;
      if (!data?.profile || request !== newestProfile.current) return;
      setUserStatus({
        subscriptionStatus: data.profile.subscriptionStatus,
        basePlanIncluded: data.profile.basePlanIncluded,
        creditsRemaining: data.profile.creditsRemaining,
        trialEndsAt: data.profile.trialEndsAt,
        // RA-7714: the allowance of the plan this account is on.
        // /api/user/profile resolves it with resolveBaseReportLimit from
        // the effective plan, so Yearly Plan (70) and Lifetime (999)
        // customers see their own number, not the catalogue 50. Not
        // reportLimits.baseLimit: that is 0 for a lifetime customer
        // stored as CANCELED or null. A non-positive value is never shown.
        reportAllowance:
          typeof data.profile.planReportAllowance === "number" &&
          data.profile.planReportAllowance > 0
            ? data.profile.planReportAllowance
            : undefined,
      });
    } catch {
      // The page stands without it.
    }
  };

  // Same FeatureEntitlement source as requireAddon / Addons "Active" badge
  const fetchPacks = async () => {
    const request = ++newestPacks.current;
    let packs: ActiveAddon[] | null = null;
    try {
      const response = await fetch("/api/addons/catalog");
      const data = response.ok ? await response.json() : null;
      if (Array.isArray(data?.addons) && Array.isArray(data.owned)) {
        const owned = new Set<string>(data.owned);
        packs = (data.addons as ActiveAddon[])
          .filter((addon) => owned.has(addon.sku))
          .map(({ sku, name, amount, currency, interval }) => ({ sku, name, amount, currency, interval }));
      }
    } catch {
      // Not known, which is said below.
    }
    // An answer from before a refresh is never shown after it.
    if (request !== newestPacks.current) return;
    if (packs) setActiveAddons(packs);
    setPacksUnknown(packs === null);
  };

  useEffect(() => {
    fetchSubscription();
    fetchPacks();
  }, []);

  const fetchSubscription = async (forceRefresh = false) => {
    const request = ++newestRequest.current;
    const overtaken = () => request !== newestRequest.current;
    if (forceRefresh) {
      setRefreshing(true);
      // Packs asked for before this are older than what comes of it.
      newestPacks.current += 1;
    }
    setLoadError(null);

    try {
      const url = forceRefresh
        ? "/api/subscription?refresh=true"
        : "/api/subscription";
      const response = await fetch(url).finally(() => {
        // Asking can have brought the plan up to date, and the month's allowance
        // goes by it. A refresh also syncs the packs from Stripe.
        void fetchProfile();
        if (forceRefresh) void fetchPacks();
      });
      if (response.ok) {
        const data = await response.json();
        if (overtaken()) return;
        setSubscription(data.subscription ?? null);
        setLoadSucceeded(true);
        if (forceRefresh) {
          const granted = data.addonSync?.granted;
          if (data.refreshed === false) {
            toast.error(
              "We could not get the latest from Stripe. This is what we last saved. Try again in a few minutes.",
            );
          } else {
            toast.success(
              typeof granted === "number" && granted > 0
                ? `Subscription refreshed — ${granted} add-on pack(s) synced`
                : "Subscription data refreshed!",
            );
          }
        }
      } else {
        const body = await response.json().catch(() => ({}));
        if (overtaken()) return;
        const message =
          typeof body.error === "string"
            ? body.error
            : "Failed to load subscription";
        setLoadError(message);
        setLoadSucceeded(false);
        if (forceRefresh) {
          toast.error(message);
        }
      }
    } catch (error) {
      if (overtaken()) return;
      console.error("Error fetching subscription:", error);
      setLoadError("Failed to load subscription");
      setLoadSucceeded(false);
      if (forceRefresh) {
        toast.error("Failed to refresh subscription data");
      }
    } finally {
      if (!overtaken()) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  };

  const checkSubscription = async () => {
    setChecking(true);
    try {
      // Reconcile from Stripe via existing GET ?refresh=true (no separate check route).
      await fetchSubscription(true);
    } finally {
      setChecking(false);
    }
  };

  // RA-1243: cancel flow now opens a dialog that captures reason + comment
  // before calling /api/cancel-subscription. Replaces the old native prompt which
  // gave users no exit survey and gave us no churn signal.
  const handleCancelSubscription = () => {
    setShowCancelDialog(true);
  };

  // RA-1245: "Update Payment Method" and "Download Invoices" both redirect
  // to the Stripe Customer Portal — one session handles card updates,
  // invoice PDFs, and billing address changes in a single PCI-compliant
  // surface. Same endpoint used by the PAST_DUE banner in #255.
  const openBillingPortal = async () => {
    setOpeningPortal(true);
    try {
      const res = await fetch("/api/subscription/portal", { method: "POST" });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        notifyError(
          body.error,
          `Unable to open billing portal (${res.status}). Please try again.`,
        );
        return;
      }
      const { url } = await res.json();
      if (url) {
        window.location.href = url;
      } else {
        notifyError("Portal did not return a URL");
      }
    } catch (err) {
      notifyError(
        err instanceof Error ? err.message : err,
        "Unable to open billing portal. Please try again.",
      );
    } finally {
      setOpeningPortal(false);
    }
  };

  const handleReactivateSubscription = async () => {
    setReactivating(true);
    try {
      const response = await fetch("/api/reactivate-subscription", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subscriptionId: subscription?.id }),
      });

      if (response.ok) {
        toast.success("Subscription reactivated successfully");
        subscriptionChanged("resumed");
        fetchSubscription();
      } else {
        const data = await response.json().catch(() => null);
        toast.error(
          apiErrorMessage(data) ?? "Failed to reactivate subscription",
        );
      }
    } catch (error) {
      console.error("Error reactivating subscription:", error);
      toast.error("Failed to reactivate subscription");
    } finally {
      setReactivating(false);
    }
  };

  const formatDate = (timestamp: number) => {
    return new Date(timestamp * 1000).toLocaleDateString("en-AU", {
      year: "numeric",
      month: "long",
      day: "numeric",
    });
  };

  const formatPrice = (amount: number, currency: string) =>
    new Intl.NumberFormat("en-AU", { style: "currency", currency }).format(amount);
  const isLifetime = subscription?.plan.name === "Lifetime";
  const chargedBeside = (isLifetime && subscription?.alsoCharged?.id) || null;
  const endsAt = subscription?.endsAt ?? subscription?.currentPeriodEnd ?? null;
  /** What the plan costs, in whole units of its currency. Null when it isn't known. */
  const planPrice =
    subscription && subscription.plan.amount !== null
      ? amountFromStripe(subscription.plan.amount, subscription.plan.currency)
      : null;

  const handleSubscribe = async (plan: PricingPlan) => {
    setPricingLoading(plan);
    try {
      const response = await fetch("/api/create-checkout-session", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        // Server resolves Stripe price from plan key — never send price ids
        // from the client (STRIPE_PRICE_* is not available in browser bundles).
        body: JSON.stringify({ plan }),
      });

      if (!response.ok) {
        const errorData = await response.json();
        // Already on a plan: billing is where to change it or settle a payment.
        if (response.status === 409 && errorData.portalRequired && errorData.url) {
          window.location.href = errorData.url;
          return;
        }
        throw new Error(
          apiErrorMessage(errorData) ?? "Failed to create checkout session",
        );
      }

      const { sessionId, url } = await response.json();
      console.log("Checkout session created:", sessionId);

      if (url) {
        console.log("Redirecting to Stripe checkout...");
        window.location.href = url;
      } else {
        console.error("No checkout URL received");
        toast.error("Failed to get checkout URL");
      }
    } catch (error) {
      console.error("Error creating checkout session:", error);
      toast.error(
        error instanceof Error
          ? error.message
          : "Failed to start checkout process",
      );
    } finally {
      setPricingLoading(null);
    }
  };

  const formatPricingAmount = (amount: number, currency: string) => {
    return new Intl.NumberFormat("en-AU", {
      style: "currency",
      currency: currency,
    }).format(amount);
  };

  if (loading) {
    // RA-1212 — skeleton mirrors the final layout so slow connections
    // don't see a blank page after clicking Login → Subscription.
    return (
      <SimpleDashboardPageFrame className="space-y-6 pb-10 pt-2">
        <div className="flex items-center justify-between">
          <div className="space-y-2">
            <Skeleton className="h-9 w-40" />
            <Skeleton className="h-4 w-64" />
          </div>
          <Skeleton className="h-10 w-32" />
        </div>
        <Skeleton className="h-40 w-full rounded-xl" />
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <Skeleton className="h-72 w-full rounded-xl" />
          <Skeleton className="h-72 w-full rounded-xl" />
          <Skeleton className="h-72 w-full rounded-xl" />
        </div>
      </SimpleDashboardPageFrame>
    );
  }

  return (
    <BillingGate>
      <SimpleDashboardPageFrame className="space-y-6 pb-10 pt-2">
        <DashboardListPageHeader
          eyebrow="Simple workspace"
          title="Account & Billing"
          description="Manage your subscription, payment method, and plan allowances."
          icon={<CreditCard className="h-7 w-7 text-brand-harbour-500" aria-hidden />}
          secondaryLinks={workspaceHubLinks({
            omitHref: "/dashboard/subscription",
          })}
          primaryAction={
            <div className="flex flex-wrap gap-2 w-full sm:w-auto">
              <button
                type="button"
                onClick={() => fetchSubscription(true)}
                disabled={refreshing}
                className="flex min-h-11 flex-1 items-center justify-center gap-2 rounded-lg border border-neutral-200 px-4 py-2 transition-colors hover:bg-neutral-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-600 dark:hover:bg-slate-700/50 sm:flex-none"
              >
                <RefreshCw
                  className={`h-4 w-4 ${refreshing ? "animate-spin" : ""}`}
                  aria-hidden
                />
                {refreshing ? "Refreshing…" : "Refresh"}
              </button>
              <button
                type="button"
                onClick={checkSubscription}
                disabled={checking}
                className="flex min-h-11 flex-1 items-center justify-center gap-2 rounded-lg bg-brand-harbour-600 px-4 py-2 text-white transition-colors hover:bg-brand-harbour-700 disabled:cursor-not-allowed disabled:opacity-50 sm:flex-none"
              >
                <CheckCircle
                  className={`h-4 w-4 ${checking ? "animate-spin" : ""}`}
                  aria-hidden
                />
                {checking ? "Checking…" : "Check subscription"}
              </button>
            </div>
          }
        />

        <PaidPlanFeatureNotice
          subscriptionStatus={planStatusForLocks(userStatus)}
        />

        {loadError && (
          <div className="mb-6 flex items-center justify-between gap-4 rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-red-700 dark:text-red-300">
            <span className="text-sm">
              Could not load subscription — {loadError}
            </span>
            <button
              type="button"
              onClick={() => void fetchSubscription(true)}
              className="flex-shrink-0 rounded px-3 py-1 text-sm border border-red-500/40 hover:bg-red-500/20 transition-colors"
            >
              Retry
            </button>
          </div>
        )}

        {subscription ? (
          <div className="grid lg:grid-cols-2 gap-6">
            {/* Current Plan */}
            <div className="p-6 rounded-lg border border-brand-mist dark:border-slate-700/50 bg-white dark:bg-slate-800/30">
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-xl font-semibold">Current Plan</h2>
                <div
                  className={`px-3 py-1 rounded-full text-sm font-medium ${
                    subscription.status === "active"
                      ? "bg-green-500/20 text-green-700 dark:text-green-400"
                      : subscription.status === "canceled"
                        ? "bg-red-500/20 text-red-700 dark:text-red-400"
                        : "bg-yellow-500/20 text-yellow-800 dark:text-yellow-400"
                  }`}
                >
                  {subscription.status.charAt(0).toUpperCase() +
                    subscription.status.slice(1)}
                </div>
              </div>

              <div className="space-y-4">
                <div>
                  <h3 className="text-2xl font-bold text-brand-navy dark:text-white">
                    {subscription.plan.name}
                  </h3>
                  <p className="text-brand-slate dark:text-slate-400">
                    {isLifetime
                      ? "Paid once"
                      : planPrice === null
                      ? "The price is on your invoices"
                      : `${formatPrice(
                          planPrice,
                          subscription.plan.currency,
                        )}/${subscription.plan.interval}`}
                  </p>
                </div>

                <div className="space-y-2">
                  <div className="flex items-center gap-2 text-sm">
                    <Calendar className="w-4 h-4 text-brand-slate dark:text-slate-400" />
                    <span className="text-brand-slate dark:text-slate-300">
                      {subscription.currentPeriodStart && subscription.currentPeriodEnd
                        ? `Current period: ${formatDate(subscription.currentPeriodStart)} - ${formatDate(subscription.currentPeriodEnd)}`
                        : subscription.currentPeriodEnd
                          ? `Current period ends ${formatDate(subscription.currentPeriodEnd)}`
                          : isLifetime
                            ? chargedBeside
                              ? "Your lifetime access is paid for. The plan you had before it is still being charged."
                              : subscription.alsoCharged === null
                                ? "We couldn't check with Stripe whether an earlier plan is still being charged. Press Refresh to check again."
                                : "Nothing more to pay"
                            : "Your billing dates are on your invoices"}
                    </span>
                  </div>

                  {subscription.cancelAtPeriodEnd === null && (
                    <div className="flex items-center gap-2 text-sm text-yellow-800 dark:text-yellow-400">
                      <AlertCircle className="w-4 h-4 shrink-0" />
                      <span>
                        We couldn&apos;t check with Stripe whether your subscription is set to end.
                        Press Refresh to check again.
                      </span>
                    </div>
                  )}

                  {subscription.cancelAtPeriodEnd && (
                    <>
                      <div className="flex items-center gap-2 text-sm text-yellow-800 dark:text-yellow-400">
                        <AlertCircle className="w-4 h-4" />
                        <span>
                          {endsAt
                            ? `Your subscription ends on ${formatDate(endsAt)}. You keep full access until then.`
                            : "Your subscription ends at the end of this billing period. You keep full access until then."}
                        </span>
                      </div>
                      {/* RA-1250: surface data export before lock-out */}
                      <div className="flex items-center gap-2 text-sm text-brand-slate dark:text-slate-400">
                        <Download className="w-4 h-4 shrink-0" />
                        <a
                          href="/api/user/export"
                          className="shrink-0 underline hover:text-brand-harbour-700 dark:hover:text-brand-harbour-300"
                          download
                        >
                          Export your data
                        </a>
                        <span>
                          — we retain cancelled-account data for 90 days.
                          If you have ever belonged to another business, you
                          get your profile only. Ask the owner of that business
                          for job records. The limit is
                          three downloads every 15 minutes from one internet
                          connection. After three, wait 15 minutes.
                        </span>
                      </div>
                    </>
                  )}
                </div>
              </div>
            </div>

            {/* Billing Actions */}
            <div className="p-6 rounded-lg border border-brand-mist dark:border-slate-700/50 bg-white dark:bg-slate-800/30">
              <h2 className="text-xl font-semibold mb-4">Billing Actions</h2>

              <div className="space-y-4">
                {subscription.cancelAtPeriodEnd ? (
                  <button
                    onClick={handleReactivateSubscription}
                    disabled={reactivating}
                    className="w-full px-4 py-3 bg-gradient-to-r from-green-500 to-emerald-500 rounded-lg font-medium hover:shadow-lg hover:shadow-green-500/50 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {reactivating
                      ? "Reactivating..."
                      : "Reactivate Subscription"}
                  </button>
                ) : isLifetime && !chargedBeside ? null : (
                  <button
                    onClick={handleCancelSubscription}
                    disabled={canceling}
                    className="w-full px-4 py-3 bg-gradient-to-r from-red-500 to-rose-500 rounded-lg font-medium hover:shadow-lg hover:shadow-red-500/50 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {canceling ? "Cancelling..." : chargedBeside ? "Cancel the earlier plan" : "Cancel Subscription"}
                  </button>
                )}

                {/* RA-1245: both buttons open the Stripe Customer Portal via
                  POST /api/subscription/portal — same endpoint the PAST_DUE
                  banner uses. Portal session handles card updates, invoice
                  downloads, and billing address changes in one surface. */}
                <button
                  onClick={openBillingPortal}
                  disabled={openingPortal}
                  className="w-full px-4 py-3 border border-slate-600 rounded-lg hover:bg-brand-cream dark:hover:bg-slate-700/50 transition-colors flex items-center justify-center gap-2 disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  <CreditCard className="w-4 h-4" />
                  {openingPortal ? "Opening…" : "Update Payment Method"}
                </button>

                <button
                  onClick={openBillingPortal}
                  disabled={openingPortal}
                  className="w-full px-4 py-3 border border-slate-600 rounded-lg hover:bg-brand-cream dark:hover:bg-slate-700/50 transition-colors flex items-center justify-center gap-2 disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  <Download className="w-4 h-4" />
                  {openingPortal ? "Opening…" : "Download Invoices"}
                </button>
              </div>
            </div>

            {/* Plan Features */}
            <div className="lg:col-span-2 p-6 rounded-lg border border-brand-mist dark:border-slate-700/50 bg-white dark:bg-slate-800/30">
              <h2 className="text-xl font-semibold mb-4">Plan Features</h2>

              <div className="grid md:grid-cols-2 gap-4">
                {/* RA-7714: only the account's own plan allowance is stated. If the
                  profile could not supply it, no number is shown rather than
                  a catalog figure that may not be this customer's. */}
                {typeof userStatus?.reportAllowance === "number" && (
                  <div className="flex items-center gap-3">
                    <Check className="w-5 h-5 text-success" />
                    <span className="text-brand-slate dark:text-slate-300">
                      {`${userStatus.reportAllowance} inspection reports per month`}
                    </span>
                  </div>
                )}
                <div className="flex items-center gap-3">
                  <Check className="w-5 h-5 text-success" />
                  <span className="text-brand-slate dark:text-slate-300">PDF & Excel export</span>
                </div>
                <div className="flex items-center gap-3">
                  <Check className="w-5 h-5 text-success" />
                  <span className="text-brand-slate dark:text-slate-300">Email support</span>
                </div>
                {/*
                  Three claims corrected here to match /pricing:
                    - "All integrations" promised things that cost extra. Three
                      of the seven $11/month add-ons in
                      lib/billing/addon-registry.ts ARE integrations
                      (bookkeeping, service CRM, payments).
                    - "NCC 2022 compliant" is a compliance assertion of the same
                      class lib/iicrc-inclusion-check.ts forbids for IICRC —
                      "complies", "certifies", "meets [the standard]". Nothing
                      in this repo certifies against the National Construction
                      Code.
                    - "Priority processing" was removed outright: it has no
                      implementation. Searching app/, lib/ and components/ for
                      "priority" returns only the sitemap's SEO weights.
                */}
                <div className="flex items-center gap-3">
                  <Check className="w-5 h-5 text-success" />
                  <span className="text-brand-slate dark:text-slate-300">
                    Integrations available as separately-priced add-ons
                  </span>
                </div>
              </div>
            </div>

            {/* Active add-on packs — FeatureEntitlement SSOT (same as requireAddon) */}
            <div className="lg:col-span-2 p-6 rounded-lg border border-brand-mist dark:border-slate-700/50 bg-white dark:bg-slate-800/30">
              <div className="mb-4 flex items-center justify-between gap-3">
                <h2 className="text-xl font-semibold">Active add-on packs</h2>
                <Link
                  href="/dashboard/addons"
                  className="text-sm text-brand-harbour-700 dark:text-brand-harbour-400 hover:text-brand-harbour-700 dark:hover:text-brand-harbour-300 underline-offset-2 hover:underline"
                >
                  Manage packs
                </Link>
              </div>
              {packsUnknown && (
                <p className="mb-3 text-sm text-brand-slate dark:text-slate-400">
                  We couldn&apos;t load your add-on packs. Press Refresh to try again.
                </p>
              )}
              {packsUnknown && activeAddons.length === 0 ? null : activeAddons.length === 0 ? (
                <p className="text-sm text-brand-slate dark:text-slate-400">
                  No add-on packs active yet.{" "}
                  <Link
                    href="/dashboard/addons"
                    className="text-brand-harbour-700 dark:text-brand-harbour-400 hover:text-brand-harbour-700 dark:hover:text-brand-harbour-300 underline-offset-2 hover:underline"
                  >
                    Browse add-ons
                  </Link>
                </p>
              ) : (
                <ul className="space-y-3">
                  {activeAddons.map((addon) => (
                    <li
                      key={addon.sku}
                      className="flex items-center justify-between gap-3 rounded-lg border border-slate-600/50 bg-white dark:bg-slate-900/40 px-4 py-3"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <CheckCircle className="w-5 h-5 shrink-0 text-success" />
                        <div className="min-w-0">
                          <p className="font-medium text-brand-navy dark:text-slate-100 truncate">
                            {addon.name}
                          </p>
                          <p className="text-xs text-brand-slate dark:text-slate-400">{addon.sku}</p>
                        </div>
                      </div>
                      <span className="shrink-0 text-sm text-brand-slate dark:text-slate-300 tabular-nums">
                        {formatPrice(addon.amount, addon.currency)}/
                        {addon.interval === "year" ? "yr" : "mo"}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        ) : loadSucceeded ? (
          <div className="space-y-8">
            {/* RA-1252: status-specific hero copy instead of hard-coded "free trial" */}
            {(() => {
              const status = userStatus?.subscriptionStatus;
              const creditsLine =
                typeof userStatus?.creditsRemaining === "number"
                  ? ` · ${userStatus.creditsRemaining} credits remaining`
                  : "";
              const trialDaysLeft = userStatus?.trialEndsAt
                ? Math.max(
                    0,
                    Math.ceil(
                      (new Date(userStatus.trialEndsAt).getTime() -
                        Date.now()) /
                        (1000 * 60 * 60 * 24),
                    ),
                  )
                : null;

              let title = "No Active Subscription";
              let body = "Choose a plan below to unlock all features.";

              if (status === "TRIAL") {
                title =
                  trialDaysLeft !== null && trialDaysLeft > 0
                    ? `${trialDaysLeft} day${trialDaysLeft === 1 ? "" : "s"} left on your trial`
                    : "Your trial has ended";
                body =
                  trialDaysLeft && trialDaysLeft > 0
                    ? `Pick a plan to keep your data and AI features when the trial ends${creditsLine}.`
                    : `Upgrade now to restore access${creditsLine}.`;
              } else if (status === "EXPIRED") {
                title = "Subscription expired";
                body =
                  "Upgrade to restore AI features. Your data is preserved for 90 days after expiry — export below if needed.";
              } else if (status === "CANCELED") {
                title = "Welcome back";
                body =
                  "Your previous subscription was cancelled. Pick up where you left off by choosing a plan below.";
              } else if (status === "PAST_DUE") {
                title = "Payment failed";
                body =
                  "Your last charge didn't go through. Update your payment method below to restore access.";
              }

              return (
                <div className="text-center py-8">
                  <div className="w-16 h-16 bg-brand-cream dark:bg-slate-700 rounded-full flex items-center justify-center mx-auto mb-4">
                    <CreditCard className="w-8 h-8 text-brand-slate dark:text-slate-400" />
                  </div>
                  <h2 className="text-2xl font-semibold text-brand-navy dark:text-white mb-2">
                    {title}
                  </h2>
                  <p className="text-brand-slate dark:text-slate-400">{body}</p>
                </div>
              );
            })()}

            {/* Pricing Cards */}
            <div className="grid md:grid-cols-3 gap-6 max-w-9xl mx-auto">
              {Object.entries(PRICING_CONFIG.pricing).map(([key, plan]) => (
                <div
                  key={key}
                  className={`relative bg-white dark:bg-slate-800/50 rounded-2xl border-2 p-6 transition-all duration-300 hover:scale-105 ${
                    plan.popular
                      ? "border-brand-harbour-500 shadow-2xl shadow-brand-harbour-500/20"
                      : "border-brand-mist dark:border-slate-700 hover:border-slate-600"
                  }`}
                >
                  {/* Popular Badge */}
                  {plan.popular && (
                    <div className="absolute -top-4 left-1/2 transform -translate-x-1/2">
                      <div className="bg-gradient-to-r from-brand-harbour-500 to-blue-500 text-white px-4 py-1 rounded-full text-sm font-semibold flex items-center gap-2">
                        <Star className="w-4 h-4" />
                        Most Popular
                      </div>
                    </div>
                  )}

                  {/* Best Value Badge */}
                  {(plan as { badge?: string }).badge && (
                    <div className="absolute -top-4 left-1/2 transform -translate-x-1/2">
                      <div className="bg-gradient-to-r from-green-500 to-emerald-500 text-white px-4 py-1 rounded-full text-sm font-semibold flex items-center gap-2">
                        <Award className="w-4 h-4" />
                        {(plan as { badge?: string }).badge}
                      </div>
                    </div>
                  )}

                  <div className="text-center mb-6">
                    <h3 className="text-xl font-bold text-brand-navy dark:text-white mb-2">
                      {plan.displayName}
                    </h3>
                    <div className="mb-4">
                      <span className="text-3xl font-bold text-brand-harbour-700 dark:text-brand-harbour-400">
                        {formatPricingAmount(plan.amount, plan.currency)}
                      </span>
                      {"interval" in plan && plan.interval && (
                        <span className="text-brand-slate dark:text-slate-400">
                          /{plan.interval as string}
                        </span>
                      )}
                    </div>

                    {/* Monthly Equivalent */}
                    {"monthlyEquivalent" in plan &&
                      (plan as any).monthlyEquivalent && (
                        <div className="text-sm text-brand-slate dark:text-slate-400">
                          ${(plan as any).monthlyEquivalent}/month equivalent
                        </div>
                      )}
                  </div>

                  {/* Features */}
                  <div className="space-y-3 mb-6">
                    {plan.features.map((feature, index) => (
                      <div key={index} className="flex items-start gap-3">
                        <Check className="w-4 h-4 text-success mt-0.5 flex-shrink-0" />
                        <span className="text-brand-slate dark:text-slate-300 text-sm">
                          {feature}
                        </span>
                      </div>
                    ))}
                  </div>

                  {/* Report Limit */}
                  <div className="mb-6 p-3 bg-brand-cream dark:bg-slate-700/30 rounded-lg">
                    <div className="flex items-center gap-2 mb-1">
                      <Zap className="w-4 h-4 text-yellow-800 dark:text-yellow-400" />
                      <span className="font-semibold text-brand-navy dark:text-white text-sm">
                        Report Limit
                      </span>
                    </div>
                    <div className="text-lg font-bold text-brand-harbour-700 dark:text-brand-harbour-400">
                      {plan.reportLimit}
                    </div>
                  </div>

                  {/* CTA Button */}
                  <button
                    onClick={() => handleSubscribe(key as PricingPlan)}
                    disabled={pricingLoading === key}
                    className={`w-full py-3 px-4 rounded-lg font-semibold transition-all duration-300 ${
                      plan.popular
                        ? "bg-gradient-to-r from-brand-harbour-500 to-blue-500 text-white hover:shadow-lg hover:shadow-brand-harbour-500/50"
                        : "bg-brand-cream dark:bg-slate-700 text-brand-navy dark:text-white hover:bg-slate-600"
                    } disabled:opacity-50 disabled:cursor-not-allowed`}
                  >
                    {pricingLoading === key ? (
                      <div className="flex items-center justify-center gap-2">
                        <div className="w-4 h-4 border-2 border-brand-mist dark:border-white/30 border-t-white rounded-full animate-spin"></div>
                        Processing...
                      </div>
                    ) : (
                      `Subscribe to ${plan.displayName}`
                    )}
                  </button>
                </div>
              ))}
            </div>

            {/* Features Comparison */}
            <div className="mt-12 max-w-9xl mx-auto">
              <h3 className="text-2xl font-bold text-brand-navy dark:text-white text-center mb-6">
                All Plans Include
              </h3>
              <div className="grid md:grid-cols-2 lg:grid-cols-4 gap-6">
                <div className="text-center p-4 bg-white dark:bg-slate-800/30 rounded-lg">
                  <Shield className="w-6 h-6 text-brand-harbour-700 dark:text-brand-harbour-400 mx-auto mb-3" />
                  <h4 className="text-lg font-semibold text-brand-navy dark:text-white mb-2">
                    Aligned to IICRC {standardCite("S500")}
                  </h4>
                  <p className="text-brand-slate dark:text-slate-400 text-sm">
                    Reports are structured on, and cite, IICRC S500 section
                    numbers
                  </p>
                </div>
                <div className="text-center p-4 bg-white dark:bg-slate-800/30 rounded-lg">
                  <Download className="w-6 h-6 text-brand-harbour-700 dark:text-brand-harbour-400 mx-auto mb-3" />
                  <h4 className="text-lg font-semibold text-brand-navy dark:text-white mb-2">
                    PDF Export
                  </h4>
                  <p className="text-brand-slate dark:text-slate-400 text-sm">
                    Professional PDF reports ready for submission
                  </p>
                </div>
                <div className="text-center p-4 bg-white dark:bg-slate-800/30 rounded-lg">
                  <Users className="w-6 h-6 text-brand-harbour-700 dark:text-brand-harbour-400 mx-auto mb-3" />
                  <h4 className="text-lg font-semibold text-brand-navy dark:text-white mb-2">
                    Client Management
                  </h4>
                  <p className="text-brand-slate dark:text-slate-400 text-sm">
                    Manage clients and track jobs
                  </p>
                </div>
                <div className="text-center p-4 bg-white dark:bg-slate-800/30 rounded-lg">
                  <Clock className="w-6 h-6 text-brand-harbour-700 dark:text-brand-harbour-400 mx-auto mb-3" />
                  <h4 className="text-lg font-semibold text-brand-navy dark:text-white mb-2">
                    Dashboard access
                  </h4>
                  <p className="text-brand-slate dark:text-slate-400 text-sm">
                    Access your data anytime, anywhere
                  </p>
                </div>
              </div>
            </div>
          </div>
        ) : null}

        {/* RA-1243: cancel dialog with reason + comment capture */}
        <CancelSubscriptionDialog
          open={showCancelDialog}
          onOpenChange={setShowCancelDialog}
          subscriptionId={chargedBeside ?? subscription?.id ?? null}
          onCancelled={() => {
            subscriptionChanged();
            fetchSubscription();
          }}
        />
      </SimpleDashboardPageFrame>
    </BillingGate>
  );
}

export default function SubscriptionPage() {
  return (
    <BillingGate>
      <SubscriptionPageContent />
    </BillingGate>
  );
}
