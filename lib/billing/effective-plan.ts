/**
 * The ONE place a stored account row becomes the plan that counts (RA-9214).
 *
 * On a client's own server (SELF_HOSTED=true) the signed licence is the plan.
 * The stored columns are written by sign-up for the shared product (TRIAL, 15
 * days, 10 credits) and can be edited by the client on their own database, so
 * they are never read there: a licensed copy would otherwise stop working when
 * a trial it never had ran out.
 *   licence valid or in grace  ACTIVE, no end date, no report credits or cap
 *   licence read-only          no plan: new work is refused, reading and
 *                              exporting are not gated on a plan (mayExport)
 *
 * On the shared deployment nothing changes: lifetimeAccess reads as ACTIVE /
 * "Lifetime", and every other row is returned as stored.
 *
 * lib/billing/__tests__/plan-field-readers.test.ts lists every file that names
 * these columns, so a new reader has to come here or give its reason.
 */
import { getLicenceStatus, isLicenceEnforcedNow } from "@/lib/licence/licence";

export const LICENCE_PLAN_NAME = "Licence";
/** Shown and compared as "no limit"; the same figure lifetime accounts use. */
export const UNLIMITED_CREDITS = 999999;

export interface StoredPlan {
  subscriptionStatus?: string | null;
  subscriptionPlan?: string | null;
  creditsRemaining?: number | null;
  trialEndsAt?: Date | null;
  lifetimeAccess?: boolean | null;
}

export interface EffectivePlan {
  subscriptionStatus: string | null;
  subscriptionPlan: string | null;
  creditsRemaining: number | null;
  trialEndsAt: Date | null;
  /** True on a client's own server: no credits are charged and no cap applies. */
  onLicence: boolean;
}

export function effectivePlan(row: StoredPlan | null | undefined): EffectivePlan {
  if (isLicenceEnforcedNow()) {
    const { writable } = getLicenceStatus();
    return {
      subscriptionStatus: writable ? "ACTIVE" : null,
      subscriptionPlan: LICENCE_PLAN_NAME,
      creditsRemaining: writable ? UNLIMITED_CREDITS : 0,
      trialEndsAt: null,
      onLicence: true,
    };
  }
  const lifetime = !!row?.lifetimeAccess;
  return {
    subscriptionStatus: lifetime ? "ACTIVE" : (row?.subscriptionStatus ?? null),
    subscriptionPlan: lifetime ? "Lifetime" : (row?.subscriptionPlan ?? null),
    creditsRemaining: lifetime ? UNLIMITED_CREDITS : (row?.creditsRemaining ?? null),
    trialEndsAt: row?.trialEndsAt ?? null,
    onLicence: false,
  };
}
