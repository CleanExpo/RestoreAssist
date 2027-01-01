"use client";

import { CLAIM_PROFILES } from "@/lib/claims/claim-profiles";

/**
 * The type of loss for jobs being imported. The other system does not say, and
 * it is fixed once the job is saved, so the person chooses it.
 */
export function LossTypeSelect({
  value,
  onChange,
  disabled = false,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <label className="flex flex-wrap items-center gap-2 text-sm text-slate-700 dark:text-slate-300">
      Type of loss for the jobs you import
      <select
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        className="min-h-[44px] rounded-lg border border-slate-300 bg-white px-3 text-slate-900 dark:border-slate-600 dark:bg-slate-700 dark:text-white"
      >
        <option value="">Choose one...</option>
        {CLAIM_PROFILES.filter((profile) => profile.offeredInNewReport).map(
          (profile) => (
            <option key={profile.id} value={profile.id}>
              {profile.shortLabel}
            </option>
          ),
        )}
      </select>
    </label>
  );
}
