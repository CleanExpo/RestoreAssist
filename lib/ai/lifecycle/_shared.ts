/**
 * SP-A Task 4 — Lifecycle AI hook plumbing.
 *
 * Cross-hook plumbing called out in spec §5.2: subscription gate + atomic
 * credit deduction + AI build + fallback template + AuditLog row. SP-A
 * ships this minimum viable surface so on-close can use it; future hooks
 * (draft-invoice, next-action, etc.) extend the same helper.
 *
 * Plan ref: docs/superpowers/plans/2026-05-14-sp-a-job-close.md Task 4.
 * Spec ref: docs/superpowers/specs/2026-05-14-signin-jobclose-audit-design.md §5.
 */
import { prisma } from "@/lib/prisma";
import { OPERATING_PROVIDERS } from "@/lib/workspace/provider-connections";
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
  /** Where the draft came from. "fallback" means AI was unavailable; not an error. */
  source: "ai" | "byok" | "fallback";
};

export type LifecycleHookResult<TDraft> =
  | LifecycleHookSuccess<TDraft>
  | LifecycleHookFailure;

export interface LifecycleHookSpec<TInput, TDraft> {
  /** Stable identifier — used in the AuditLog action name. e.g. "close_summary". */
  feature: string;
  userId: string;
  /** Optional workspace/org id — surface where BYOK keys live. */
  orgId?: string | null;
  /** The hook-specific input the build+fallback functions consume. */
  input: TInput;
  /** Produces the AI draft. Throws on AI failure → fallback path is taken. */
  build: (ctx: { input: TInput; useByok: boolean }) => Promise<TDraft>;
  /** Deterministic template returned when AI is unavailable or credits exhausted. */
  fallback: (input: TInput) => TDraft;
  /**
   * The draft must be the template: no model is asked and no credit is taken.
   * The subscription gate and the AuditLog row still apply.
   */
  templateOnly?: boolean;
  /** Inspection id to anchor the AuditLog row to. Required. */
  inspectionId: string;
  /**
   * RA-7893 — the inspection's creator and creation time. The plan, and the
   * balance a trial charge lands on, are those of the business the
   * inspection belongs to (getEffectiveSubscriptionForResource), not of
   * whichever organisation the creator or the caller is in today.
   */
  resource: { creatorId: string; createdAt: Date };
}

/**
 * Runs a lifecycle AI hook honouring the §5.2 invariants:
 *   - Subscription allowlist (TRIAL/ACTIVE today; LIFETIME slot reserved).
 *   - Atomic credit deduction (rule 9) — never read-then-write.
 *   - BYOK fallback — skips credit deduction.
 *   - On zero credits → fallback template; NOT an error.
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
  // the business owner's plan, and a trial charge lands on the owner's
  // balance (`effective.id`), not on the technician's null credits. The
  // business is the INSPECTION's: a technician who has since moved
  // organisation never bills the new owner for an old job. The caller
  // (spec.userId) may be a colleague, not the creator: the inspection's
  // business must also be the caller's (resourceBillsToCaller), or nobody is
  // charged.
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

  // 2. BYOK detection — if the workspace has a ProviderConnection, route
  //    through the user's own key and skip platform credit deduction.
  const useByok = await detectByok(spec.orgId ?? user.organizationId);

  // 3. Atomic credit deduction (platform path only).
  if (!useByok && status === "TRIAL") {
    const result = await prisma.user.updateMany({
      where: { id: effective.id, creditsRemaining: { gte: 1 } },
      data: {
        creditsRemaining: { decrement: 1 },
        totalCreditsUsed: { increment: 1 },
      },
    });
    if (result.count === 0) {
      // Zero credits — return fallback template, NOT an error.
      const draft = spec.fallback(spec.input);
      await writeAuditLog(spec, "fallback");
      return { ok: true, draft, source: "fallback" };
    }
  }

  // 4. Run the AI build. On internal failure, fall back to template so the
  //    user-facing journey never breaks (§13.5 subscription regression).
  try {
    const draft = await spec.build({ input: spec.input, useByok });
    await writeAuditLog(spec, useByok ? "byok" : "ai");
    return { ok: true, draft, source: useByok ? "byok" : "ai" };
  } catch (err) {
    console.error(
      `[lifecycle:${spec.feature}] build failed for user ${spec.userId}:`,
      err,
    );
    const draft = spec.fallback(spec.input);
    await writeAuditLog(spec, "fallback");
    return { ok: true, draft, source: "fallback" };
  }
}

async function detectByok(orgId: string | null | undefined): Promise<boolean> {
  if (!orgId) return false;
  // ProviderConnection is keyed by workspaceId in this codebase; org ↔ workspace
  // is 1:1 for tradies today. If the org has any ACTIVE provider connection,
  // route through BYOK.
  // Only an AI key counts: a voice (ElevenLabs) or SMS (Twilio) connection
  // must not route AI work through BYOK.
  const conn = await prisma.providerConnection.findFirst({
    where: { workspaceId: orgId, status: "ACTIVE", provider: { in: OPERATING_PROVIDERS } },
    select: { id: true },
  });
  return Boolean(conn);
}

async function writeAuditLog<TInput, TDraft>(
  spec: LifecycleHookSpec<TInput, TDraft>,
  source: "ai" | "byok" | "fallback",
): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        inspectionId: spec.inspectionId,
        userId: spec.userId,
        action: `AI_GENERATED_${spec.feature.toUpperCase()}`,
        changes: JSON.stringify({ source }),
      },
    });
  } catch (err) {
    // Audit failures must not break the hook — log + swallow.
    console.error(`[lifecycle:${spec.feature}] AuditLog write failed:`, err);
  }
}
