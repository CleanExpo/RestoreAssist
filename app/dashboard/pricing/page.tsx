"use client";

import { apiErrorMessage } from "@/lib/api-error-message";
import { CUSTOMER_WATER_STANDARD } from "@/lib/nir-standards-mapping";
import { useState } from "react";
import {
  Check,
  Star,
  Zap,
  Shield,
  Download,
  Users,
  Clock,
  Award,
} from "lucide-react";
import { PRICING_CONFIG, type PricingPlan } from "@/lib/pricing";
import toast from "react-hot-toast";
import BillingGate from "@/components/capacitor/BillingGate";

function PricingPageContent() {
  const [loading, setLoading] = useState<string | null>(null);

  const handleSubscribe = async (plan: PricingPlan) => {
    setLoading(plan);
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
      setLoading(null);
    }
  };

  const formatPrice = (amount: number, currency: string) => {
    return new Intl.NumberFormat("en-AU", {
      style: "currency",
      currency: currency,
    }).format(amount);
  };

  return (
    <BillingGate>
      <div className="min-h-screen bg-gradient-to-br from-white dark:from-slate-950 via-brand-cloud dark:via-slate-900 to-brand-cloud dark:to-slate-950">
        <div className="container mx-auto px-4 py-8">
          {/* Header */}
          <div className="text-center mb-12">
            <h1 className="text-4xl font-bold text-brand-navy dark:text-white mb-4">
              Choose Your Plan
            </h1>
            <p className="text-xl text-brand-slate dark:text-slate-400 max-w-9xl mx-auto">
              Select the perfect plan for your water damage restoration
              business. All plans include reports structured on{" "}
              {CUSTOMER_WATER_STANDARD} sections and professional reporting tools.
            </p>
          </div>

          {/* Pricing Cards */}
          <div className="grid md:grid-cols-3 gap-8 max-w-9xl mx-auto">
            {Object.entries(PRICING_CONFIG.pricing).map(([key, plan]) => (
              <div
                key={key}
                className={`relative bg-white dark:bg-slate-800/50 rounded-2xl border-2 p-8 transition-all duration-300 hover:scale-105 ${
                  plan.popular
                    ? "border-brand-harbour-500 shadow-2xl shadow-brand-harbour-500/20"
                    : "border-brand-mist dark:border-slate-700 hover:border-slate-600"
                }`}
              >
                {/* Popular Badge */}
                {plan.popular && (
                  <div className="absolute -top-4 left-1/2 transform -translate-x-1/2">
                    <div className="bg-gradient-to-r from-brand-harbour-500 to-blue-500 text-white px-6 py-2 rounded-full text-sm font-semibold flex items-center gap-2">
                      <Star className="w-4 h-4" />
                      Most Popular
                    </div>
                  </div>
                )}

                {/* Best Value Badge */}
                {(plan as { badge?: string }).badge && (
                  <div className="absolute -top-4 left-1/2 transform -translate-x-1/2">
                    <div className="bg-gradient-to-r from-green-500 to-emerald-500 text-white px-6 py-2 rounded-full text-sm font-semibold flex items-center gap-2">
                      <Award className="w-4 h-4" />
                      {(plan as { badge?: string }).badge}
                    </div>
                  </div>
                )}

                <div className="text-center mb-8">
                  <h3 className="text-2xl font-bold text-brand-navy dark:text-white mb-2">
                    {plan.displayName}
                  </h3>
                  <div className="mb-4">
                    <span className="text-4xl font-bold text-brand-harbour-700 dark:text-brand-harbour-400">
                      {formatPrice(plan.amount, plan.currency)}
                    </span>
                    {"interval" in plan && plan.interval && (
                      <span className="text-brand-slate dark:text-slate-400">/{plan.interval}</span>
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
                <div className="space-y-4 mb-8">
                  {plan.features.map((feature, index) => (
                    <div key={index} className="flex items-start gap-3">
                      <Check className="w-5 h-5 text-success mt-0.5 flex-shrink-0" />
                      <span className="text-brand-slate dark:text-slate-300">{feature}</span>
                    </div>
                  ))}
                </div>

                {/* Report Limit */}
                <div className="mb-6 p-4 bg-brand-cream dark:bg-slate-700/30 rounded-lg">
                  <div className="flex items-center gap-2 mb-2">
                    <Zap className="w-5 h-5 text-yellow-800 dark:text-yellow-400" />
                    <span className="font-semibold text-brand-navy dark:text-white">
                      Report Limit
                    </span>
                  </div>
                  <div className="text-2xl font-bold text-brand-harbour-700 dark:text-brand-harbour-400">
                    {plan.reportLimit}
                  </div>
                  <div className="text-sm text-brand-slate dark:text-slate-400">
                    Reports per month
                  </div>
                </div>

                {/* CTA Button */}
                <button
                  onClick={() => handleSubscribe(key as PricingPlan)}
                  disabled={loading === key}
                  className={`w-full py-4 px-6 rounded-lg font-semibold text-lg transition-all duration-300 ${
                    plan.popular
                      ? "bg-gradient-to-r from-brand-harbour-500 to-blue-500 text-white hover:shadow-lg hover:shadow-brand-harbour-500/50"
                      : "bg-brand-cream dark:bg-slate-700 text-brand-navy dark:text-white hover:bg-slate-600"
                  } disabled:opacity-50 disabled:cursor-not-allowed`}
                >
                  {loading === key ? (
                    <div className="flex items-center justify-center gap-2">
                      <div className="w-5 h-5 border-2 border-brand-mist dark:border-white/30 border-t-white rounded-full animate-spin"></div>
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
          <div className="mt-16 max-w-9xl mx-auto">
            <h2 className="text-3xl font-bold text-brand-navy dark:text-white text-center mb-8">
              All Plans Include
            </h2>
            <div className="grid md:grid-cols-2 lg:grid-cols-4 gap-6">
              <div className="text-center p-6 bg-white dark:bg-slate-800/30 rounded-lg">
                <Shield className="w-8 h-8 text-brand-harbour-700 dark:text-brand-harbour-400 mx-auto mb-4" />
                <h3 className="text-lg font-semibold text-brand-navy dark:text-white mb-2">
                  Aligned to {CUSTOMER_WATER_STANDARD}
                </h3>
                <p className="text-brand-slate dark:text-slate-400 text-sm">
                  Reports are structured on, and cite, IICRC S500 section
                  numbers. Alignment with the standard, not certification
                </p>
              </div>
              <div className="text-center p-6 bg-white dark:bg-slate-800/30 rounded-lg">
                <Download className="w-8 h-8 text-brand-harbour-700 dark:text-brand-harbour-400 mx-auto mb-4" />
                <h3 className="text-lg font-semibold text-brand-navy dark:text-white mb-2">
                  PDF Export
                </h3>
                <p className="text-brand-slate dark:text-slate-400 text-sm">
                  Professional PDF reports ready for insurance and client
                  submission
                </p>
              </div>
              <div className="text-center p-6 bg-white dark:bg-slate-800/30 rounded-lg">
                <Users className="w-8 h-8 text-brand-harbour-700 dark:text-brand-harbour-400 mx-auto mb-4" />
                <h3 className="text-lg font-semibold text-brand-navy dark:text-white mb-2">
                  Client Management
                </h3>
                <p className="text-brand-slate dark:text-slate-400 text-sm">
                  Manage clients, track jobs, and maintain detailed records
                </p>
              </div>
              <div className="text-center p-6 bg-white dark:bg-slate-800/30 rounded-lg">
                <Clock className="w-8 h-8 text-brand-harbour-700 dark:text-brand-harbour-400 mx-auto mb-4" />
                <h3 className="text-lg font-semibold text-brand-navy dark:text-white mb-2">
                  Dashboard access
                </h3>
                <p className="text-brand-slate dark:text-slate-400 text-sm">
                  Access your reports and data anytime, anywhere with cloud
                  storage
                </p>
              </div>
            </div>
          </div>

          {/* FAQ Section */}
          <div className="mt-16 max-w-9xl mx-auto">
            <h2 className="text-3xl font-bold text-brand-navy dark:text-white text-center mb-8">
              Frequently Asked Questions
            </h2>
            <div className="space-y-6">
              <div className="bg-white dark:bg-slate-800/30 rounded-lg p-6">
                <h3 className="text-lg font-semibold text-brand-navy dark:text-white mb-2">
                  What happens after my free trial ends?
                </h3>
                <p className="text-brand-slate dark:text-slate-400">
                  When your {PRICING_CONFIG.free.trialDays}-day trial ends or
                  its {PRICING_CONFIG.free.trialReportCredits} report credits
                  are used, whichever comes first, you&apos;ll need to subscribe
                  to keep creating reports. Your existing reports remain
                  listed, but downloading their PDFs requires an active
                  subscription.
                </p>
              </div>
              <div className="bg-white dark:bg-slate-800/30 rounded-lg p-6">
                <h3 className="text-lg font-semibold text-brand-navy dark:text-white mb-2">
                  Can I change my plan later?
                </h3>
                <p className="text-brand-slate dark:text-slate-400">
                  Yes! You can upgrade or downgrade your plan at any time.
                  Changes take effect immediately, and you'll be charged or
                  credited proportionally.
                </p>
              </div>
              <div className="bg-white dark:bg-slate-800/30 rounded-lg p-6">
                <h3 className="text-lg font-semibold text-brand-navy dark:text-white mb-2">
                  Is my data secure?
                </h3>
                <p className="text-brand-slate dark:text-slate-400">
                  Absolutely. We use enterprise-grade security with encrypted
                  data storage and secure connections. Your client data is
                  protected and never shared with third parties.
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </BillingGate>
  );
}

export default function PricingPage() {
  return (
    <BillingGate>
      <PricingPageContent />
    </BillingGate>
  );
}
