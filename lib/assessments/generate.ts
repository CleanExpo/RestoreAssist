/**
 * Assessment generation orchestrator — RA-1717.
 *
 * Public entry point for "give me the report + scope + estimate for
 * inspection X under domain Y". Dispatches to a domain plug-in via
 * the registry, persists the result on `AssessmentGeneration`, and
 * returns the typed artefact set.
 *
 * Tenancy: the route handler is responsible for asserting the caller
 * owns the inspection (lib/auth/assert-tenancy.ts). This function
 * trusts the input — it never re-checks permissions beyond what the
 * domain plug-in does internally for its own data dependencies.
 *
 * Budget: AI-using domain plug-ins MUST consult lib/ai/budget-guard
 * before calling Anthropic. The WATER domain is rule-based and skips
 * the guard. Future domains add `costEstimateUsd` to their result so
 * the workspace's daily total accumulates.
 */

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { PilotContractError } from "@/lib/pilot-tester/budget-contract";
import { isClash, retryClash } from "@/lib/pilot-tester/turns";
import type {
  AssessmentDomain,
  AssessmentGenerationResult,
  GenerationMeta,
} from "./types";
import { getDomainPlugin } from "./registry";
import { enhanceReportProse, resolveProseKey } from "./ai-prose";

/** What a pilot generation does besides an ordinary one. */
export interface PilotGeneration {
  /**
   * Checks the caller's authority and holds it while `operation` runs. It keeps
   * a database transaction open, so `operation` is either the provider request
   * alone or database work that uses `tx`.
   */
  withAuthority: <T>(operation: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
  /**
   * Runs before every request, in the lock that covers them all. Returns how
   * many milliseconds the request may take, and throws if it may not be sent.
   */
  beforeRequest: (tx: Prisma.TransactionClient) => Promise<number>;
  /** A request is about to be sent, so from here on there may be a charge. */
  requestStarting: () => void;
  /**
   * What the requests cost, told as soon as they end: the proven charge, and
   * the most that requests with an unknown cost may add to it. Runs in the lock
   * that covers them.
   */
  costKnown: (tx: Prisma.TransactionClient, costUsd: number, uncertainUsd: number) => Promise<void>;
  /** Runs in the transaction that saves the assessment. */
  onSave: (tx: Prisma.TransactionClient, assessmentGenerationId: string) => Promise<void>;
}

export interface GenerateAssessmentArgs {
  inspectionId: string;
  domain: AssessmentDomain;
  /** Workspace paying for the generation; null for legacy single-user. */
  workspaceId: string | null;
  /** User who triggered the generation — recorded as `generatedBy` for audit. */
  userId: string;
  /** Domain-specific payload (see DomainGenerateInput.options). */
  options?: Record<string, unknown> | null;
  /**
   * When true, after the rule-based plug-in produces the report
   * sections, run them through Claude Haiku to rewrite each body into
   * investigator-grade prose. Standards citations are preserved
   * verbatim. Failures degrade silently to the rule-based output.
   */
  enhanceWithAi?: boolean;
  /** Present only for an authenticated pilot reservation. */
  pilotBudgetReservationId?: string | null;
  /** Set when a pilot receipt already holds the maximum for every provider call. */
  pilot?: PilotGeneration;
}

export type GenerateAssessmentResult =
  | { ok: true; result: AssessmentGenerationResult; persistedId: string }
  | {
      ok: false;
      status: 400 | 404 | 422 | 429 | 500;
      code: string;
      message: string;
    };

export async function generateAssessment(
  args: GenerateAssessmentArgs,
): Promise<GenerateAssessmentResult> {
  const plugin = getDomainPlugin(args.domain);
  if (!plugin) {
    return {
      ok: false,
      status: 400,
      code: "UNKNOWN_DOMAIN",
      message: `domain ${args.domain} is not registered`,
    };
  }

  const generated = await plugin.generate({
    inspectionId: args.inspectionId,
    workspaceId: args.workspaceId,
    userId: args.userId,
    options: args.options ?? null,
  });

  if (!generated.ok) {
    return {
      ok: false,
      status:
        generated.code === "NOT_FOUND"
          ? 404
          : generated.code === "INSUFFICIENT_DATA"
            ? 422
            : generated.code === "BUDGET_EXCEEDED"
              ? 429
              : 500,
      code: generated.code,
      message: generated.message,
    };
  }

  // Optional AI prose enhancement of the report sections.
  // Never blocks: degrades to rule-based on any failure.
  let reportSections = generated.data.report.sections;
  let proseModel: string | null = generated.data.meta.modelUsed;
  let proseLatencyMs = generated.data.meta.latencyMs;
  let proseCostUsd = generated.data.meta.costEstimateUsd;

  const { pilot } = args;
  const key = args.enhanceWithAi ? await resolveProseKey(args.userId) : null;
  let requestStarted = false;
  const request = (tx?: Prisma.TransactionClient) =>
    enhanceReportProse({
      domain: args.domain,
      sections: reportSections,
      workspaceId: args.workspaceId,
      userId: args.userId,
      pilotAccounting: !!pilot,
      beforeRequest: pilot && tx
        ? async () => {
            const timeoutMs = await pilot.beforeRequest(tx);
            pilot.requestStarting();
            requestStarted = true;
            return timeoutMs;
          }
        : undefined,
      key,
    });
  let proseResult: Awaited<ReturnType<typeof request>> | null = null;
  if (key && pilot) {
    const keepCost = async (tx: Prisma.TransactionClient, sent: NonNullable<typeof proseResult>) => {
      if (sent.costUsd === null) return;
      const uncertainUsd = sent.uncertainUsd ?? 0;
      await pilot.costKnown(tx, (generated.data.meta.costEstimateUsd ?? 0) + sent.costUsd - uncertainUsd, uncertainUsd);
    };
    try {
      await retryClash(() => pilot.withAuthority(async (tx) => {
        const sent = await request(tx);
        proseResult = sent;
        await keepCost(tx, sent);
      }), () => !requestStarted);
    } catch (err) {
      const sent = proseResult;
      if (!sent || !isClash(err)) throw err;
      // Only the saved cost was undone. Keep it again and use the paid reply.
      await retryClash(() => pilot.withAuthority((tx) => keepCost(tx, sent)));
    }
  } else if (key) {
    proseResult = await request();
  }

  if (proseResult) {
    reportSections = proseResult.sections;
    if (proseResult.modelUsed) {
      proseModel = proseModel
        ? `${proseModel}+${proseResult.modelUsed}`
        : proseResult.modelUsed;
    }
    if (proseResult.latencyMs !== null) {
      proseLatencyMs = proseLatencyMs + proseResult.latencyMs;
    }
    if (proseResult.costUsd !== null) {
      proseCostUsd = (proseCostUsd ?? 0) + proseResult.costUsd;
    }
  }

  const meta: GenerationMeta = {
    domain: args.domain,
    generatedAt: new Date(),
    modelUsed: proseModel,
    latencyMs: proseLatencyMs,
    // A generation receipt is accounting evidence. Rule-only generations cost
    // exactly $0 rather than an ambiguous null that cannot be reconciled.
    costEstimateUsd: proseCostUsd ?? 0,
    workspaceId: generated.data.meta.workspaceId,
  };

  const result: AssessmentGenerationResult = {
    report: { sections: reportSections },
    scope: generated.data.scope,
    estimate: generated.data.estimate,
    citations: generated.data.citations,
    meta,
  };

  const save = async (db: Prisma.TransactionClient) => {
    const row = await db.assessmentGeneration.create({
      data: {
        inspectionId: args.inspectionId,
        assessmentType: args.domain,
        // Json fields — Prisma takes plain object/array literals.
        reportSections: result.report.sections as object,
        scopeItems: result.scope.items as object,
        estimateLines: result.estimate.lines as object,
        citations: result.citations as object,
        modelUsed: meta.modelUsed,
        latencyMs: meta.latencyMs,
        costEstimateUsd: meta.costEstimateUsd,
        workspaceId: meta.workspaceId,
        generatedById: args.userId,
        pilotBudgetReservationId: args.pilotBudgetReservationId ?? null,
      },
      select: { id: true },
    });
    // Store the exact externally-visible JSON (including its generated ID).
    // The pilot judge/adjuster hash this payload; rebuilding it from partial
    // columns would be lossy (notably estimate totals).
    await db.assessmentGeneration.update({
      where: { id: row.id },
      data: {
        pilotArtefactPayload: JSON.parse(
          JSON.stringify({ assessmentGenerationId: row.id, ...result }),
        ),
      },
    });
    return row.id;
  };

  // Persist for audit + cache. Failure to persist must NOT lose the
  // generated content — surface a 500 with the result still attached.
  try {
    const persistedId = pilot
      ? // Checked again: authority may have gone since the request.
        await retryClash(() => pilot.withAuthority(async (tx) => {
          const id = await save(tx);
          await pilot.onSave(tx, id);
          return id;
        }))
      : await save(prisma);
    return { ok: true, result, persistedId };
  } catch (err) {
    if (err instanceof PilotContractError) throw err;
    console.error("[assessments.generate] persistence failed", err);
    return {
      ok: false,
      status: 500,
      code: "PERSISTENCE_FAILED",
      message: "Generated artefacts could not be persisted",
    };
  }
}
