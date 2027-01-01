"use client";

import { planStatusForLocks } from "@/lib/billing/paid-base-plan-copy";
import { useState, useEffect, useRef } from "react";
import {
  parseRateInput,
  pricingSaveErrorText,
  rateInputValue,
} from "@/lib/pricing/rate-input";
import { Save, RefreshCw, Plus, Trash2, Lock } from "lucide-react";
import { useRouter } from "next/navigation";
import toast from "react-hot-toast";
import BillingGate from "@/components/capacitor/BillingGate";
import { isCapacitorIOS } from "@/lib/capacitor";

interface PricingConfigurationProps {
  isOnboarding?: boolean;
}

interface PricingConfig {
  id?: string;
  masterQualifiedNormalHours: number | null;
  masterQualifiedSaturday: number | null;
  masterQualifiedSunday: number | null;
  qualifiedTechnicianNormalHours: number | null;
  qualifiedTechnicianSaturday: number | null;
  qualifiedTechnicianSunday: number | null;
  labourerNormalHours: number | null;
  labourerSaturday: number | null;
  labourerSunday: number | null;
  airMoverAxialDailyRate: number | null;
  airMoverCentrifugalDailyRate: number | null;
  dehumidifierLGRDailyRate: number | null;
  dehumidifierDesiccantDailyRate: number | null;
  afdUnitLargeDailyRate: number | null;
  extractionTruckMountedHourlyRate: number | null;
  extractionElectricHourlyRate: number | null;
  injectionDryingSystemDailyRate: number | null;
  antimicrobialTreatmentRate: number | null;
  mouldRemediationTreatmentRate: number | null;
  biohazardTreatmentRate: number | null;
  administrationFee: number | null;
  callOutFee: number | null;
  thermalCameraUseCostPerAssessment: number | null;
}

interface CustomField {
  name: string;
  value: number;
}

type CustomFieldsCategory =
  | "labour"
  | "equipment"
  | "chemical"
  | "fees"
  | "consumables";

interface CustomFields {
  labour?: CustomField[];
  equipment?: CustomField[];
  chemical?: CustomField[];
  fees?: CustomField[];
  /** Gap 3: the business's consumables list, priced per unit. */
  consumables?: CustomField[];
}

export default function PricingConfiguration({
  isOnboarding = false,
}: PricingConfigurationProps) {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [config, setConfig] = useState<PricingConfig | null>(null);
  const [canEdit, setCanEdit] = useState(true);
  const [hasApiKey, setHasApiKey] = useState(false);
  const [subscriptionStatus, setSubscriptionStatus] = useState<string | null>(
    null,
  );
  const [customFields, setCustomFields] = useState<CustomFields>({
    labour: [],
    equipment: [],
    chemical: [],
    fees: [],
    consumables: [],
  });
  const [formData, setFormData] = useState<PricingConfig>({
    masterQualifiedNormalHours: 85.0,
    masterQualifiedSaturday: 127.5,
    masterQualifiedSunday: 170.0,
    qualifiedTechnicianNormalHours: 65.0,
    qualifiedTechnicianSaturday: 97.5,
    qualifiedTechnicianSunday: 130.0,
    labourerNormalHours: 45.0,
    labourerSaturday: 67.5,
    labourerSunday: 90.0,
    airMoverAxialDailyRate: 25.0,
    airMoverCentrifugalDailyRate: 35.0,
    dehumidifierLGRDailyRate: 45.0,
    dehumidifierDesiccantDailyRate: 65.0,
    afdUnitLargeDailyRate: 40.0,
    extractionTruckMountedHourlyRate: 120.0,
    extractionElectricHourlyRate: 80.0,
    injectionDryingSystemDailyRate: 150.0,
    antimicrobialTreatmentRate: 8.5,
    // RA-7001: founder-approved starting figure (2026-07-06).
    mouldRemediationTreatmentRate: 65.0,
    biohazardTreatmentRate: 25.0,
    administrationFee: 250.0,
    callOutFee: 150.0,
    thermalCameraUseCostPerAssessment: 75.0,
  });

  const fetchSubscriptionStatus = async () => {
    try {
      const response = await fetch("/api/user/profile");
      if (response.ok) {
        const data = await response.json();
        setSubscriptionStatus(planStatusForLocks(data.profile));
      }
    } catch (error) {
      console.error("Error fetching subscription status:", error);
    }
  };

  const fetchPricingConfig = async () => {
    setLoading(true);
    try {
      // Fetch subscription status first
      const profileResponse = await fetch("/api/user/profile");
      let currentSubscriptionStatus = subscriptionStatus;
      if (profileResponse.ok) {
        const profileData = await profileResponse.json();
        currentSubscriptionStatus = planStatusForLocks(profileData.profile);
        setSubscriptionStatus(currentSubscriptionStatus);
      }

      const response = await fetch("/api/pricing-config");
      const data = await response.json();

      setHasApiKey(data.hasApiKey ?? false);

      // Lock pricing configuration for free users
      const isTrial =
        currentSubscriptionStatus === "TRIAL" ||
        currentSubscriptionStatus === "trial";
      setCanEdit(!isTrial);

      if (data.pricingConfig) {
        setConfig(data.pricingConfig);
        setFormData(data.pricingConfig);

        // Load custom fields
        if (data.pricingConfig.customFields) {
          setCustomFields({
            labour: data.pricingConfig.customFields.labour || [],
            equipment: data.pricingConfig.customFields.equipment || [],
            chemical: data.pricingConfig.customFields.chemical || [],
            fees: data.pricingConfig.customFields.fees || [],
            consumables: data.pricingConfig.customFields.consumables || [],
          });
        }
      } else if (data.defaults) {
        setFormData(data.defaults);
      }
    } catch (error) {
      console.error("Error fetching pricing config:", error);
      toast.error("Failed to load pricing configuration");
    } finally {
      setLoading(false);
    }
  };

  // Latest-callback refs: the mount effect must run exactly once, as before.
  const fetchPricingConfigRef = useRef(fetchPricingConfig);
  const fetchSubscriptionStatusRef = useRef(fetchSubscriptionStatus);
  useEffect(() => {
    fetchPricingConfigRef.current = fetchPricingConfig;
    fetchSubscriptionStatusRef.current = fetchSubscriptionStatus;
  });

  useEffect(() => {
    fetchPricingConfigRef.current();
    fetchSubscriptionStatusRef.current();
  }, []);

  const handleSave = async () => {
    if (!canEdit) {
      if (subscriptionStatus === "TRIAL") {
        toast.error(
          "Pricing configuration is locked for free users. Upgrade to unlock this feature.",
        );
        // RA-1842: do not auto-redirect to billing surfaces on iOS Capacitor.
        // Subscriptions are managed on the website per App Review Guideline 3.1.1.
        if (!isCapacitorIOS()) {
          router.push("/dashboard/pricing");
        }
      } else {
        toast.error(
          "Pricing configuration cannot be modified after API key is set",
        );
      }
      return;
    }

    setSaving(true);
    try {
      // Filter out empty custom fields
      const cleanedCustomFields: CustomFields = {};
      Object.keys(customFields).forEach((category) => {
        const fields = customFields[category as CustomFieldsCategory];
        if (fields && fields.length > 0) {
          cleanedCustomFields[category as CustomFieldsCategory] = fields.filter(
            (f) => f.name.trim() !== "",
          );
        }
      });

      const response = await fetch("/api/pricing-config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...formData,
          customFields:
            Object.keys(cleanedCustomFields).length > 0
              ? cleanedCustomFields
              : null,
        }),
      });

      if (response.ok) {
        const data = await response.json();
        setConfig(data.pricingConfig);
        if (data.pricingConfig.customFields) {
          setCustomFields({
            labour: data.pricingConfig.customFields.labour || [],
            equipment: data.pricingConfig.customFields.equipment || [],
            chemical: data.pricingConfig.customFields.chemical || [],
            fees: data.pricingConfig.customFields.fees || [],
            consumables: data.pricingConfig.customFields.consumables || [],
          });
        }
        toast.success("Pricing configuration saved successfully");

        // If in onboarding flow, check status and redirect to next step
        if (isOnboarding) {
          // Wait a moment for the API to update
          await new Promise((resolve) => setTimeout(resolve, 500));

          const onboardingResponse = await fetch("/api/onboarding/status");
          if (onboardingResponse.ok) {
            const onboardingData = await onboardingResponse.json();
            if (onboardingData.nextStep) {
              const nextStepRoute =
                onboardingData.steps[onboardingData.nextStep]?.route;
              if (nextStepRoute) {
                toast.success(
                  "Step 3 complete! Redirecting to create your first report...",
                  { duration: 2000 },
                );
                setTimeout(() => {
                  router.push(`${nextStepRoute}?onboarding=true`);
                }, 2000);
                return;
              }
            } else {
              // All steps complete
              toast.success("Onboarding complete! Redirecting to reports...", {
                duration: 2000,
              });
              setTimeout(() => {
                router.push("/dashboard/reports/new");
              }, 2000);
              return;
            }
          }
        }
      } else {
        const body = await response.json().catch(() => null);
        toast.error(pricingSaveErrorText(body));
      }
    } catch (error) {
      console.error("Error saving pricing config:", error);
      toast.error("Failed to save pricing configuration");
    } finally {
      setSaving(false);
    }
  };

  const addCustomField = (category: CustomFieldsCategory) => {
    setCustomFields((prev) => ({
      ...prev,
      [category]: [...(prev[category] || []), { name: "", value: 0 }],
    }));
  };

  const removeCustomField = (category: CustomFieldsCategory, index: number) => {
    setCustomFields((prev) => ({
      ...prev,
      [category]: (prev[category] || []).filter((_, i) => i !== index),
    }));
  };

  const updateCustomField = (
    category: CustomFieldsCategory,
    index: number,
    field: Partial<CustomField>,
  ) => {
    setCustomFields((prev) => ({
      ...prev,
      [category]: (prev[category] || []).map((f, i) =>
        i === index ? { ...f, ...field } : f,
      ),
    }));
  };

  const handleInputChange = (field: keyof PricingConfig, value: string) => {
    // RA-8281: a cleared input is an unset rate (null), never 0.
    setFormData((prev) => ({ ...prev, [field]: parseRateInput(value) }));
  };

  const renderCustomFields = (
    category: CustomFieldsCategory,
    categoryLabel: string,
  ) => {
    const fields = customFields[category] || [];

    return (
      <div className="mt-6 pt-6 border-t border-slate-200 dark:border-slate-700">
        <div className="flex items-center justify-between mb-4">
          <h4 className="font-medium text-slate-700 dark:text-slate-300">
            Custom {categoryLabel} Fields
          </h4>
          {canEdit && (
            <button
              onClick={() => addCustomField(category)}
              className="flex items-center gap-2 px-3 py-1.5 text-sm border border-slate-300 dark:border-slate-600 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700/50 transition-colors text-slate-700 dark:text-slate-300"
            >
              <Plus className="w-4 h-4" />
              Add Field
            </button>
          )}
        </div>

        {fields.length === 0 ? (
          <p className="text-sm text-slate-500 dark:text-slate-500 italic">
            No custom fields added yet
          </p>
        ) : (
          <div className="space-y-3">
            {fields.map((field, index) => (
              <div key={index} className="flex gap-3 items-center">
                <div className="flex-1">
                  <input
                    type="text"
                    placeholder="Field name"
                    value={field.name}
                    onChange={(e) =>
                      updateCustomField(category, index, {
                        name: e.target.value,
                      })
                    }
                    disabled={!canEdit}
                    className="w-full px-3 py-2 bg-slate-100 dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-slate-400"
                  />
                </div>
                <div className="w-32">
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-500 dark:text-slate-400">
                      $
                    </span>
                    <input
                      type="number"
                      step="0.01"
                      placeholder="Value"
                      value={field.value || ""}
                      onChange={(e) =>
                        updateCustomField(category, index, {
                          value: parseFloat(e.target.value) || 0,
                        })
                      }
                      disabled={!canEdit}
                      className="w-full pl-8 pr-3 py-2 bg-slate-100 dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-slate-400"
                    />
                  </div>
                </div>
                {canEdit && (
                  <button
                    onClick={() => removeCustomField(category, index)}
                    className="p-2 text-red-400 hover:bg-red-500/10 rounded-lg transition-colors"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    );
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-brand-harbour-500"></div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Locked Banner for Free Users — gated for iOS App Review (RA-1842) */}
      <BillingGate fallback={null}>
        {subscriptionStatus === "TRIAL" && (
          <div className="p-4 rounded-lg border border-amber-500/50 bg-amber-500/10 flex items-start gap-3">
            <Lock className="w-5 h-5 text-amber-400 flex-shrink-0 mt-0.5" />
            <div className="flex-1">
              <h3 className="font-semibold text-amber-400 mb-1">
                Pricing Configuration Locked
              </h3>
              <p className="text-sm text-slate-700 dark:text-slate-300 mb-3">
                Pricing configuration is locked for free users. Upgrade to
                unlock this feature and customise your rates.
              </p>
              <button
                onClick={() => router.push("/dashboard/pricing")}
                className="px-4 py-2 bg-gradient-to-r from-yellow-500 to-orange-500 rounded-lg font-medium hover:shadow-lg hover:shadow-orange-500/50 transition-all text-white text-sm"
              >
                Upgrade Now
              </button>
            </div>
          </div>
        )}
      </BillingGate>


      <div className="flex items-center justify-between">
        <div></div>
        <div className="flex gap-2">
          <button
            onClick={fetchPricingConfig}
            className="flex items-center gap-2 px-4 py-2 border border-slate-300 dark:border-slate-600 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700/50 transition-colors text-slate-700 dark:text-slate-300"
          >
            <RefreshCw className="w-4 h-4" />
            Refresh
          </button>
          <button
            onClick={handleSave}
            disabled={saving || !canEdit}
            className="flex items-center gap-2 px-4 py-2 bg-gradient-to-r from-blue-500 to-brand-harbour-500 rounded-lg font-medium hover:shadow-lg hover:shadow-blue-500/50 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Save className="w-4 h-4" />
            {saving ? "Saving..." : "Save Configuration"}
          </button>
        </div>
      </div>

      {hasApiKey && !config && (
        <div className="p-4 rounded-lg border border-blue-500/50 bg-blue-500/10 flex items-start gap-3">
          <Lock className="w-5 h-5 text-blue-400 flex-shrink-0 mt-0.5" />
          <div>
            <h3 className="font-semibold text-blue-400 mb-1">
              Initial Pricing Setup
            </h3>
            <p className="text-sm text-slate-700 dark:text-slate-300">
              Please configure your pricing to get started. You can modify it
              anytime.
            </p>
          </div>
        </div>
      )}

      <div className="space-y-6">
        {/* Labour Rates Section */}
        <div className="p-6 rounded-lg border border-slate-200 dark:border-slate-700/50 bg-slate-50 dark:bg-slate-800/30">
          <h3 className="text-xl font-semibold mb-4 text-slate-900 dark:text-white">
            Labour Rates (AUD per hour)
          </h3>

          <div className="space-y-4">
            {/* Master Qualified Technician */}
            <div className="border-l-4 border-brand-harbour-500 pl-4">
              <h4 className="font-medium mb-3 text-slate-800 dark:text-white">
                Master Qualified Technician
              </h4>
              <div className="grid md:grid-cols-3 gap-4">
                <div>
                  <label className="block text-sm font-medium mb-2 text-slate-700 dark:text-slate-300">
                    Normal Hours
                  </label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-500 dark:text-slate-400">
                      $
                    </span>
                    <input
                      type="number"
                      step="0.01"
                      value={rateInputValue(formData.masterQualifiedNormalHours)}
                      onChange={(e) =>
                        handleInputChange(
                          "masterQualifiedNormalHours",
                          e.target.value,
                        )
                      }
                      disabled={!canEdit}
                      className="w-full pl-8 pr-4 py-2 bg-white dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white"
                    />
                  </div>
                </div>
                <div>
                  <label className="block text-sm font-medium mb-2 text-slate-700 dark:text-slate-300">
                    Saturday
                  </label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-500 dark:text-slate-400">
                      $
                    </span>
                    <input
                      type="number"
                      step="0.01"
                      value={rateInputValue(formData.masterQualifiedSaturday)}
                      onChange={(e) =>
                        handleInputChange(
                          "masterQualifiedSaturday",
                          e.target.value,
                        )
                      }
                      disabled={!canEdit}
                      className="w-full pl-8 pr-4 py-2 bg-white dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white"
                    />
                  </div>
                </div>
                <div>
                  <label className="block text-sm font-medium mb-2 text-slate-700 dark:text-slate-300">
                    Sunday
                  </label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-500 dark:text-slate-400">
                      $
                    </span>
                    <input
                      type="number"
                      step="0.01"
                      value={rateInputValue(formData.masterQualifiedSunday)}
                      onChange={(e) =>
                        handleInputChange(
                          "masterQualifiedSunday",
                          e.target.value,
                        )
                      }
                      disabled={!canEdit}
                      className="w-full pl-8 pr-4 py-2 bg-white dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white"
                    />
                  </div>
                </div>
              </div>
            </div>

            {/* Qualified Technician */}
            <div className="border-l-4 border-blue-500 pl-4">
              <h4 className="font-medium mb-3 text-slate-800 dark:text-white">
                Qualified Technician
              </h4>
              <div className="grid md:grid-cols-3 gap-4">
                <div>
                  <label className="block text-sm font-medium mb-2 text-slate-700 dark:text-slate-300">
                    Normal Hours
                  </label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-500 dark:text-slate-400">
                      $
                    </span>
                    <input
                      type="number"
                      step="0.01"
                      value={rateInputValue(formData.qualifiedTechnicianNormalHours)}
                      onChange={(e) =>
                        handleInputChange(
                          "qualifiedTechnicianNormalHours",
                          e.target.value,
                        )
                      }
                      disabled={!canEdit}
                      className="w-full pl-8 pr-4 py-2 bg-white dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white"
                    />
                  </div>
                </div>
                <div>
                  <label className="block text-sm font-medium mb-2 text-slate-700 dark:text-slate-300">
                    Saturday
                  </label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-500 dark:text-slate-400">
                      $
                    </span>
                    <input
                      type="number"
                      step="0.01"
                      value={rateInputValue(formData.qualifiedTechnicianSaturday)}
                      onChange={(e) =>
                        handleInputChange(
                          "qualifiedTechnicianSaturday",
                          e.target.value,
                        )
                      }
                      disabled={!canEdit}
                      className="w-full pl-8 pr-4 py-2 bg-white dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white"
                    />
                  </div>
                </div>
                <div>
                  <label className="block text-sm font-medium mb-2 text-slate-700 dark:text-slate-300">
                    Sunday
                  </label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-500 dark:text-slate-400">
                      $
                    </span>
                    <input
                      type="number"
                      step="0.01"
                      value={rateInputValue(formData.qualifiedTechnicianSunday)}
                      onChange={(e) =>
                        handleInputChange(
                          "qualifiedTechnicianSunday",
                          e.target.value,
                        )
                      }
                      disabled={!canEdit}
                      className="w-full pl-8 pr-4 py-2 bg-white dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white"
                    />
                  </div>
                </div>
              </div>
            </div>

            {/* Labourer */}
            <div className="border-l-4 border-green-500 pl-4">
              <h4 className="font-medium mb-3 text-slate-800 dark:text-white">
                Labourer
              </h4>
              <div className="grid md:grid-cols-3 gap-4">
                <div>
                  <label className="block text-sm font-medium mb-2 text-slate-700 dark:text-slate-300">
                    Normal Hours
                  </label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-500 dark:text-slate-400">
                      $
                    </span>
                    <input
                      type="number"
                      step="0.01"
                      value={rateInputValue(formData.labourerNormalHours)}
                      onChange={(e) =>
                        handleInputChange("labourerNormalHours", e.target.value)
                      }
                      disabled={!canEdit}
                      className="w-full pl-8 pr-4 py-2 bg-white dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white"
                    />
                  </div>
                </div>
                <div>
                  <label className="block text-sm font-medium mb-2 text-slate-700 dark:text-slate-300">
                    Saturday
                  </label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-500 dark:text-slate-400">
                      $
                    </span>
                    <input
                      type="number"
                      step="0.01"
                      value={rateInputValue(formData.labourerSaturday)}
                      onChange={(e) =>
                        handleInputChange("labourerSaturday", e.target.value)
                      }
                      disabled={!canEdit}
                      className="w-full pl-8 pr-4 py-2 bg-white dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white"
                    />
                  </div>
                </div>
                <div>
                  <label className="block text-sm font-medium mb-2 text-slate-700 dark:text-slate-300">
                    Sunday
                  </label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-500 dark:text-slate-400">
                      $
                    </span>
                    <input
                      type="number"
                      step="0.01"
                      value={rateInputValue(formData.labourerSunday)}
                      onChange={(e) =>
                        handleInputChange("labourerSunday", e.target.value)
                      }
                      disabled={!canEdit}
                      className="w-full pl-8 pr-4 py-2 bg-white dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white"
                    />
                  </div>
                </div>
              </div>
            </div>
          </div>
          {renderCustomFields("labour", "Labour")}
        </div>

        {/* Equipment Rental Rates Section */}
        <div className="p-6 rounded-lg border border-slate-200 dark:border-slate-700/50 bg-slate-50 dark:bg-slate-800/30">
          <h3 className="text-xl font-semibold mb-4 text-slate-900 dark:text-white">
            Equipment Rental Rates
          </h3>

          <div className="grid md:grid-cols-2 gap-4">
            <div>
              <label className="block text-sm font-medium mb-2 text-slate-700 dark:text-slate-300">
                Air Mover (Axial) - Daily Rate
              </label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-500 dark:text-slate-400">
                  $
                </span>
                <input
                  type="number"
                  step="0.01"
                  value={rateInputValue(formData.airMoverAxialDailyRate)}
                  onChange={(e) =>
                    handleInputChange("airMoverAxialDailyRate", e.target.value)
                  }
                  disabled={!canEdit}
                  className="w-full pl-8 pr-4 py-2 bg-white dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white"
                />
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium mb-2 text-slate-700 dark:text-slate-300">
                Air Mover (Centrifugal) - Daily Rate
              </label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-500 dark:text-slate-400">
                  $
                </span>
                <input
                  type="number"
                  step="0.01"
                  value={rateInputValue(formData.airMoverCentrifugalDailyRate)}
                  onChange={(e) =>
                    handleInputChange(
                      "airMoverCentrifugalDailyRate",
                      e.target.value,
                    )
                  }
                  disabled={!canEdit}
                  className="w-full pl-8 pr-4 py-2 bg-white dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white"
                />
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium mb-2 text-slate-700 dark:text-slate-300">
                Dehumidifier (LGR) - Daily Rate
              </label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-400">
                  $
                </span>
                <input
                  type="number"
                  step="0.01"
                  value={rateInputValue(formData.dehumidifierLGRDailyRate)}
                  onChange={(e) =>
                    handleInputChange(
                      "dehumidifierLGRDailyRate",
                      e.target.value,
                    )
                  }
                  disabled={!canEdit}
                  className="w-full pl-8 pr-4 py-2 bg-white dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white"
                />
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium mb-2 text-slate-700 dark:text-slate-300">
                Dehumidifier (Desiccant) - Daily Rate
              </label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-400">
                  $
                </span>
                <input
                  type="number"
                  step="0.01"
                  value={rateInputValue(formData.dehumidifierDesiccantDailyRate)}
                  onChange={(e) =>
                    handleInputChange(
                      "dehumidifierDesiccantDailyRate",
                      e.target.value,
                    )
                  }
                  disabled={!canEdit}
                  className="w-full pl-8 pr-4 py-2 bg-white dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white"
                />
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium mb-2 text-slate-700 dark:text-slate-300">
                AFD Unit (Large) - Daily Rate
              </label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-400">
                  $
                </span>
                <input
                  type="number"
                  step="0.01"
                  value={rateInputValue(formData.afdUnitLargeDailyRate)}
                  onChange={(e) =>
                    handleInputChange("afdUnitLargeDailyRate", e.target.value)
                  }
                  disabled={!canEdit}
                  className="w-full pl-8 pr-4 py-2 bg-white dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white"
                />
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium mb-2 text-slate-700 dark:text-slate-300">
                Extraction (Truck-Mounted) - Hourly Rate
              </label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-400">
                  $
                </span>
                <input
                  type="number"
                  step="0.01"
                  value={rateInputValue(formData.extractionTruckMountedHourlyRate)}
                  onChange={(e) =>
                    handleInputChange(
                      "extractionTruckMountedHourlyRate",
                      e.target.value,
                    )
                  }
                  disabled={!canEdit}
                  className="w-full pl-8 pr-4 py-2 bg-white dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white"
                />
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium mb-2 text-slate-700 dark:text-slate-300">
                Extraction (Electric) - Hourly Rate
              </label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-400">
                  $
                </span>
                <input
                  type="number"
                  step="0.01"
                  value={rateInputValue(formData.extractionElectricHourlyRate)}
                  onChange={(e) =>
                    handleInputChange(
                      "extractionElectricHourlyRate",
                      e.target.value,
                    )
                  }
                  disabled={!canEdit}
                  className="w-full pl-8 pr-4 py-2 bg-white dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white"
                />
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium mb-2 text-slate-700 dark:text-slate-300">
                Injection Drying System - Daily Rate
              </label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-400">
                  $
                </span>
                <input
                  type="number"
                  step="0.01"
                  value={rateInputValue(formData.injectionDryingSystemDailyRate)}
                  onChange={(e) =>
                    handleInputChange(
                      "injectionDryingSystemDailyRate",
                      e.target.value,
                    )
                  }
                  disabled={!canEdit}
                  className="w-full pl-8 pr-4 py-2 bg-white dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white"
                />
              </div>
            </div>
          </div>
          {renderCustomFields("equipment", "Equipment")}
        </div>

        {/* Chemical Treatment Rates Section */}
        <div className="p-6 rounded-lg border border-slate-200 dark:border-slate-700/50 bg-slate-50 dark:bg-slate-800/30">
          <h3 className="text-xl font-semibold mb-4 text-slate-900 dark:text-white">
            Chemical Treatment Rates (AUD per sqm)
          </h3>

          <div className="grid md:grid-cols-3 gap-4">
            <div>
              <label className="block text-sm font-medium mb-2 text-slate-700 dark:text-slate-300">
                Antimicrobial Treatment
              </label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-400">
                  $
                </span>
                <input
                  type="number"
                  step="0.01"
                  value={rateInputValue(formData.antimicrobialTreatmentRate)}
                  onChange={(e) =>
                    handleInputChange(
                      "antimicrobialTreatmentRate",
                      e.target.value,
                    )
                  }
                  disabled={!canEdit}
                  className="w-full pl-8 pr-4 py-2 bg-white dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white"
                />
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium mb-2 text-slate-700 dark:text-slate-300">
                Mould Remediation Treatment
              </label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-400">
                  $
                </span>
                <input
                  type="number"
                  step="0.01"
                  value={rateInputValue(formData.mouldRemediationTreatmentRate)}
                  onChange={(e) =>
                    handleInputChange(
                      "mouldRemediationTreatmentRate",
                      e.target.value,
                    )
                  }
                  disabled={!canEdit}
                  className="w-full pl-8 pr-4 py-2 bg-white dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white"
                />
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium mb-2 text-slate-700 dark:text-slate-300">
                Biohazard Treatment
              </label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-400">
                  $
                </span>
                <input
                  type="number"
                  step="0.01"
                  value={rateInputValue(formData.biohazardTreatmentRate)}
                  onChange={(e) =>
                    handleInputChange("biohazardTreatmentRate", e.target.value)
                  }
                  disabled={!canEdit}
                  className="w-full pl-8 pr-4 py-2 bg-white dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white"
                />
              </div>
            </div>
          </div>
          {renderCustomFields("chemical", "Chemical")}
        </div>

        {/* Fees Section */}
        <div className="p-6 rounded-lg border border-slate-200 dark:border-slate-700/50 bg-slate-50 dark:bg-slate-800/30">
          <h3 className="text-xl font-semibold mb-4 text-slate-900 dark:text-white">
            Fees
          </h3>

          <div className="grid md:grid-cols-3 gap-4">
            <div>
              <label className="block text-sm font-medium mb-2 text-slate-700 dark:text-slate-300">
                Administration Fee
              </label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-400">
                  $
                </span>
                <input
                  type="number"
                  step="0.01"
                  value={rateInputValue(formData.administrationFee)}
                  onChange={(e) =>
                    handleInputChange("administrationFee", e.target.value)
                  }
                  disabled={!canEdit}
                  className="w-full pl-8 pr-4 py-2 bg-white dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white"
                />
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium mb-2 text-slate-700 dark:text-slate-300">
                Call-Out Fee
              </label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-400">
                  $
                </span>
                <input
                  type="number"
                  step="0.01"
                  value={rateInputValue(formData.callOutFee)}
                  onChange={(e) =>
                    handleInputChange("callOutFee", e.target.value)
                  }
                  disabled={!canEdit}
                  className="w-full pl-8 pr-4 py-2 bg-white dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white"
                />
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium mb-2 text-slate-700 dark:text-slate-300">
                Thermal Camera Use (per assessment)
              </label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-400">
                  $
                </span>
                <input
                  type="number"
                  step="0.01"
                  value={rateInputValue(formData.thermalCameraUseCostPerAssessment)}
                  onChange={(e) =>
                    handleInputChange(
                      "thermalCameraUseCostPerAssessment",
                      e.target.value,
                    )
                  }
                  disabled={!canEdit}
                  className="w-full pl-8 pr-4 py-2 bg-white dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-900 dark:text-white"
                />
              </div>
            </div>
          </div>
          {renderCustomFields("fees", "Fees")}
        </div>

        {/* Consumables (gap 3): what technicians record per visit, at these rates */}
        <div className="p-6 rounded-lg border border-slate-200 dark:border-slate-700/50 bg-slate-50 dark:bg-slate-800/30">
          <h3 className="text-xl font-semibold mb-2 text-slate-900 dark:text-white">
            Consumables
          </h3>
          <p className="text-sm text-slate-600 dark:text-slate-400 mb-4">
            Items your technicians use on a job (bags, chemicals, tape), with the
            price you charge per unit, excluding GST. They pick from this list on site.
          </p>
          {renderCustomFields("consumables", "Consumable")}
        </div>
      </div>
    </div>
  );
}
