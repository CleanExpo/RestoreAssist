/**
 * SP-A Task 4 — Lifecycle AI hook plumbing.
 *
 * Cross-hook plumbing called out in spec §5.2: subscription gate + AI build on
 * the business's own key + fallback template + AuditLog row. SP-A
 * ships this minimum viable surface so on-close can use it; future hooks
 * (draft-invoice, next-action, etc.) extend the same helper.
 *
 * Plan ref: docs/superpowers/plans/2026-05-14-sp-a-job-close.md Task 4.
 * Spec ref: docs/superpowers/specs/2026-05-14-signin-jobclose-audit-design.md §5.
 */
import { getLatestAIIntegration, type AIIntegration } from "@/lib/ai-provider";
import { prisma } from "@/lib/prisma";
import { isEffectivePlanCurrent } from "@/lib/billing/subscription-gate";
import {
  getEffectiveSubscriptionForResource,
  resourceBillsToCaller,
} from "@/lib/organization-credits";

export type LifecycleHookFailure = {
  ok: false;
  code: "SUBSCRIPTION_REQUIRED" | "INTERNAL_ERROR";
  message: string;
};

export type LifecycleHookSuccess<TDraft> = {
  ok: true;
  draft: TDraft;
  /**
   * Where the draft came from. "byok" is the business's own AI key. "fallback"
   * is the template; not an error.
   */
  source: "byok" | "fallback";
};

export type LifecycleHookResult<TDraft> =
  LifecycleHookSuccess<TDraft> | LifecycleHookFailure;

export interface LifecycleHookSpec<TInput, TDraft> {
  /** Stable identifier — used in the AuditLog action name. e.g. "close_summary". */
  feature: string;
  userId: string;
  /** The hook-specific input the build+fallback functions consume. */
  input: TInput;
  /**
   * Produces the AI draft with the business's own key, and only that key.
   * Throws on AI failure → fallback path is taken.
   */
  build: (ctx: { input: TInput; ownKey: AIIntegration }) => Promise<TDraft>;
  /** Deterministic template returned when there is no own key or it fails. */
  fallback: (input: TInput) => TDraft;
  /**
   * The draft must be the template: no model is asked.
   * The subscription gate and the AuditLog row still apply.
   */
  templateOnly?: boolean;
  /** Inspection id to anchor the AuditLog row to. Required. */
  inspectionId: string;
  /**
   * RA-7893 — the inspection's creator and creation time. The plan, and the
   * AI key used, are those of the business the inspection belongs to (getEffectiveSubscriptionForResource), not of
   * whichever organisation the creator or the caller is in today.
   */
  resource: { creatorId: string; createdAt: Date };
}

/**
 * Runs a lifecycle AI hook honouring the §5.2 invariants:
 *   - Subscription allowlist (TRIAL/ACTIVE today; LIFETIME slot reserved).
 *   - The business's own AI key or the template (RA-9188). No platform key or
 *     hosted model is used, and no credit is taken.
 *   - No key, or a key that fails → fallback template; NOT an error.
 *   - AuditLog row written regardless of source so admins can compare draft vs final.
 */
export async function runLifecycleHook<TInput, TDraft>(
  spec: LifecycleHookSpec<TInput, TDraft>,
): Promise<LifecycleHookResult<TDraft>> {
  // 1. Subscription gate.
  const user = await prisma.user.findUnique({
    where: { id: spec.userId },
    select: { organizationId: true },
  });
  if (!user) {
    return {
      ok: false,
      code: "SUBSCRIPTION_REQUIRED",
      message: "User not found",
    };
  }
  // RA-7893: an invited technician (subscriptionStatus null by design) uses
  // the business owner's plan and AI key (`effective.id`). The business is the
  // INSPECTION's: a technician who has since moved organisation never spends
  // the new owner's key on an old job. The caller (spec.userId) may be a
  // colleague, not the creator: the inspection's business must also be the
  // caller's (resourceBillsToCaller), or no key is used.
  const effective = (await resourceBillsToCaller(spec.userId, {
    userId: spec.resource.creatorId,
    createdAt: spec.resource.createdAt,
  }))
    ? await getEffectiveSubscriptionForResource(
        spec.resource.creatorId,
        spec.resource.createdAt,
      )
    : null;
  const status = effective?.subscriptionStatus ?? null;
  if (!effective || !isEffectivePlanCurrent(effective)) {
    return {
      ok: false,
      code: "SUBSCRIPTION_REQUIRED",
      message: `Subscription status ${status ?? "MISSING"} not permitted`,
    };
  }

  if (spec.templateOnly) {
    const draft = spec.fallback(spec.input);
    await writeAuditLog(spec, "fallback");
    return { ok: true, draft, source: "fallback" };
  }

  // 2. Run the AI build on the business's own key. No key, or any failure,
  //    gives the template so the user-facing journey never breaks (§13.5).
  let ownKey: AIIntegration | null = null;
  let draft: TDraft;
  try {
    ownKey = await getLatestAIIntegration(effective.id);
    if (!ownKey) {
      await writeAuditLog(spec, "fallback");
      return { ok: true, draft: spec.fallback(spec.input), source: "fallback" };
    }
    draft = await spec.build({ input: spec.input, ownKey });
  } catch (err) {
    // A provider's error text can repeat the key, so only its kind is logged.
    console.error(
      `[lifecycle:${spec.feature}] build failed for user ${spec.userId}:`,
      {
        provider: ownKey?.provider ?? null,
        error: err instanceof Error ? err.name : typeof err,
        status: (err as { status?: unknown } | null)?.status ?? null,
      },
    );
    await writeAuditLog(spec, "fallback");
    return { ok: true, draft: spec.fallback(spec.input), source: "fallback" };
  }
  await writeAuditLog(spec, "byok", ownKey.provider);
  return { ok: true, draft, source: "byok" };
}

async function writeAuditLog<TInput, TDraft>(
  spec: LifecycleHookSpec<TInput, TDraft>,
  source: "byok" | "fallback",
  provider?: AIIntegration["provider"],
): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        inspectionId: spec.inspectionId,
        userId: spec.userId,
        action: `AI_GENERATED_${spec.feature.toUpperCase()}`,
        changes: JSON.stringify({ source, provider }),
      },
    });
  } catch (err) {
    // Audit failures must not break the hook — log + swallow.
    console.error(`[lifecycle:${spec.feature}] AuditLog write failed:`, err);
  }
}
