/**
 * RA-6801 — platform-managed trial credential.
 *
 * A TRIAL account with remaining report credits may generate reports on the
 * platform Anthropic key until they upgrade or add BYOK. Paid / expired /
 * zero-credit accounts must not reach that key (D-006 / D-022).
 *
 * This module is the single owner of that predicate and of the platform key
 * itself. Gates (onboarding, check-credits, setup byok_keys) must call here —
 * do not re-derive "is this a funded trial?" at the call site.
 *
 * RA-8908: the platform key is default deny. `resolveWorkspaceAiKey` never
 * returns it. The only way to it is {@link takePlatformReportGrant}, for a
 * surface listed in {@link PLATFORM_KEY_SURFACES}, after one report credit has
 * been taken. A new AI caller therefore needs the business's own key unless
 * someone adds it to that list.
 */

import type { NextRequest, NextResponse } from "next/server";
import { getEffectiveSubscription, getOrganizationOwner } from "@/lib/organization-credits";
import { hasActiveOperatingProviderConnection } from "@/lib/workspace/provider-connections";
import type { ProviderConnectionStatus } from "@/lib/workspace/provider-connections";
import { listConfiguredAiConnections } from "@/lib/services/integrations/ai-connections";
import { applyRateLimit } from "@/lib/rate-limiter";
import {
  reserveTrialReportCredit,
  returnTrialReportCredit,
  type TrialCreditReservation,
  type TrialCreditReturn,
} from "@/lib/report-limits";

export interface FundedTrialAccountInput {
  subscriptionStatus: string | null | undefined;
  creditsRemaining: number | null | undefined;
  trialEndsAt: Date | string | null | undefined;
  now?: Date;
}

export interface PlatformTrialEligibilityInput extends FundedTrialAccountInput {
  platformKeyPresent: boolean;
}

export interface PlatformTrialCoverage {
  /** Account eligibility only; independent of provider configuration. */
  fundedTrial: boolean;
  platformKeyPresent: boolean;
  /** A configured Anthropic connection is authoritative over platform fallback. */
  platformProviderStatus?: ProviderConnectionStatus;
  /** Funded trial, platform key present, and no configured Anthropic override. */
  canUsePlatformTrial: boolean;
}

/**
 * Account shape only — no credential. A funded trial is the D-022 audience:
 * platform should power Basic reports. Missing env must not be rewritten as
 * "this owner must paste a key" (RA-7569).
 */
export function isFundedTrialAccount(input: FundedTrialAccountInput): boolean {
  if (input.subscriptionStatus !== "TRIAL") return false;
  if ((input.creditsRemaining ?? 0) < 1) return false;

  if (input.trialEndsAt) {
    const endsAt = new Date(input.trialEndsAt);
    if (!Number.isNaN(endsAt.getTime())) {
      const now = input.now ?? new Date();
      if (endsAt.getTime() <= now.getTime()) return false;
    }
  }

  return true;
}

/**
 * Pure eligibility check — no I/O. Used by the async wrappers and by unit
 * tests that must prove both the pass and the fail-closed cases.
 */
export function isPlatformTrialEligible(
  input: PlatformTrialEligibilityInput,
): boolean {
  if (!input.platformKeyPresent) return false;
  return isFundedTrialAccount(input);
}

/**
 * Fail-closed: missing, blank, or non-Anthropic env values are not a
 * platform trial key. Prefix matches `providerForKey` in lib/ai-provider.ts
 * (sk-ant-…) so a mis-set OPENAI/OpenRouter secret cannot green the gate.
 */
export function isPlatformTrialApiKeyConfigured(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return readPlatformTrialApiKey(env) !== null;
}

function readPlatformTrialApiKey(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const key = env.ANTHROPIC_API_KEY?.trim();
  if (!key) return null;
  if (!key.startsWith("sk-ant-")) return null;
  return key;
}

/**
 * Split funded-trial eligibility from usable platform fallback. A configured
 * Anthropic connection remains authoritative, without changing trial funding.
 * Wizard / onboarding copy must use this — `canUsePlatformTrialCredential`
 * is fail-closed on a missing env key and must not decide the BYOK hard gate.
 */
export async function describePlatformTrialCoverage(
  userId: string,
): Promise<PlatformTrialCoverage> {
  const platformKeyPresent = isPlatformTrialApiKeyConfigured();
  const ownerId = (await getOrganizationOwner(userId)) || userId;
  const sub = await getEffectiveSubscription(ownerId);
  if (!sub) {
    return {
      fundedTrial: false,
      platformKeyPresent,
      canUsePlatformTrial: false,
    };
  }

  const fundedTrial = isFundedTrialAccount({
    subscriptionStatus: sub.subscriptionStatus,
    creditsRemaining: sub.creditsRemaining,
    trialEndsAt: sub.trialEndsAt,
  });

  // Presence metadata only: no decryption, provisioning or provider probe.
  // The resolver never substitutes platform credentials for a configured
  // Anthropic key, including one that is disabled, failed or unreadable.
  const canonical = fundedTrial
    ? await listConfiguredAiConnections(ownerId)
    : null;
  const platformProvider = canonical?.connections.find(
    (connection) => connection.provider === "ANTHROPIC",
  );

  return {
    fundedTrial,
    platformKeyPresent,
    ...(platformProvider ? { platformProviderStatus: platformProvider.status } : {}),
    canUsePlatformTrial: fundedTrial && platformKeyPresent && !platformProvider,
  };
}

/**
 * True when this user (or their org owner) is on an in-date TRIAL with at
 * least one report credit, the platform key is present, and no configured
 * Anthropic connection overrides platform fallback.
 */
export async function canUsePlatformTrialCredential(
  userId: string,
): Promise<boolean> {
  return (await describePlatformTrialCoverage(userId)).canUsePlatformTrial;
}

/**
 * Gate used by check-credits / Make a Report: BYOK wins; otherwise a funded
 * trial may proceed on the platform key.
 */
export async function hasReportGenerationCredential(
  userId: string,
): Promise<boolean> {
  const ownerId = (await getOrganizationOwner(userId)) || userId;
  if (await hasActiveOperatingProviderConnection(ownerId)) return true;
  return canUsePlatformTrialCredential(ownerId);
}

/** True when `apiKey` is the platform's own Anthropic key. */
export function isPlatformTrialKey(apiKey: string): boolean {
  return apiKey === readPlatformTrialApiKey();
}

/**
 * The platform's OpenAI key for standards embeddings in RestoreAssist's own
 * work: platform support tools and scheduled ingestion. Never for a customer
 * request; a customer gets it only inside a {@link PlatformReportGrant}.
 */
export function platformStaffEmbeddingKey(): string | null {
  return process.env.OPENAI_API_KEY?.trim() || null;
}

/**
 * The closed list of actions that may spend the platform key, each after one
 * report credit. Setting an entry to false sends that action back to the
 * business's own key.
 */
export const PLATFORM_KEY_SURFACES = Object.freeze({
  "report-create": true,
  "report-generate-enhanced": true,
  "inspection-report-optimised": true,
  "report-client-summary": true,
});

export type PlatformKeySurface = keyof typeof PLATFORM_KEY_SURFACES;

/**
 * Ceiling on grants per business per day. Credits bound successful calls; this
 * also bounds calls that fail and hand the credit back.
 */
export const PLATFORM_GRANTS_PER_DAY = 60;

export type ReportAiGrantRefusalReason = "NO_CREDITS" | "DAILY_LIMIT";

export class ReportAiGrantRefusedError extends Error {
  constructor(
    public readonly reason: ReportAiGrantRefusalReason,
    /** The limiter's own 429, when that is why. */
    public readonly response: NextResponse | null = null,
  ) {
    super(
      reason === "NO_CREDITS"
        ? "No credits remaining. Please subscribe to continue."
        : "Daily limit for AI report actions reached. Please try again tomorrow.",
    );
    this.name = "ReportAiGrantRefusedError";
  }
}

export interface PlatformReportGrant {
  apiKey: string;
  /** Platform OpenAI key for standards embeddings, if one is configured. */
  embeddingApiKey: string | null;
  /** Hand the credit back, once. Never throws. */
  refund(): Promise<void>;
}

function isListedSurface(surface: string): boolean {
  return (
    Object.prototype.hasOwnProperty.call(PLATFORM_KEY_SURFACES, surface) &&
    PLATFORM_KEY_SURFACES[surface as PlatformKeySurface] === true
  );
}

/**
 * The platform key for one report action. Null when the action is not listed
 * or the business is not eligible. Otherwise one report credit is taken before
 * the key is returned; ReportAiGrantRefusedError when it cannot be.
 * Callers use `takeReportAiKey`, which tries the business's own key first.
 */
export async function takePlatformReportGrant(
  request: NextRequest,
  userId: string,
  surface: PlatformKeySurface,
): Promise<PlatformReportGrant | null> {
  if (!isListedSurface(surface)) return null;
  const ownerId = (await getOrganizationOwner(userId)) || userId;
  if (!(await canUsePlatformTrialCredential(ownerId))) return null;
  const apiKey = readPlatformTrialApiKey();
  if (!apiKey) return null;

  const limited = await applyRateLimit(request, {
    windowMs: 24 * 60 * 60 * 1000,
    maxRequests: PLATFORM_GRANTS_PER_DAY,
    prefix: "platform-ai-grant",
    key: ownerId,
    failClosedOnUpstashError: true,
  });
  if (limited) throw new ReportAiGrantRefusedError("DAILY_LIMIT", limited);

  // Eligibility above is advisory; this write is what decides.
  let reservation: TrialCreditReservation;
  try {
    reservation = await reserveTrialReportCredit(userId);
  } catch (error) {
    if (error instanceof Error && error.message === "INSUFFICIENT_CREDITS") {
      throw new ReportAiGrantRefusedError("NO_CREDITS");
    }
    throw error;
  }

  let returning: Promise<TrialCreditReturn> | null = null;
  return {
    apiKey,
    embeddingApiKey: platformStaffEmbeddingKey(),
    async refund() {
      const current = (returning ??= returnTrialReportCredit(reservation));
      const outcome = await current;
      if (outcome === "returned") return;
      console.error("[platform-ai-grant] credit not confirmed returned", {
        userId,
        surface,
        outcome,
      });
      // Nothing was written, so a later call may try again.
      if (outcome === "not-returned" && returning === current) returning = null;
    },
  };
}
