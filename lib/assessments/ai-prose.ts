/**
 * AI prose enhancement for RA-1717 assessment reports.
 *
 * Takes the rule-based ReportSection[] produced by a domain plug-in
 * and rewrites each section's `body` into investigator-grade prose
 * grounded in the existing citations and the inspection's structured
 * data. Citations are passed through verbatim — the AI is forbidden
 * from inventing standards references.
 *
 * Contract:
 * - Workspace daily AI budget is consulted *before* the call.
 * - On budget exhaustion, error, or bad model output: returns the
 *   original sections unchanged + a `degraded` flag. Pilots never
 *   get a 500 because the prose layer broke.
 * - The model receives ONLY the heading + bullet/short body + the
 *   declared citations. No PII beyond what the rule layer chose to
 *   include. No fields get added or removed.
 *
 * Cost: ~$0.001-0.005 per assessment at Claude Haiku pricing
 * (5–8 sections × ~300 input + 200 output tokens each).
 */

import Anthropic from "@anthropic-ai/sdk";
import { resolveWorkspaceAiKey } from "@/lib/ai/resolve-workspace-ai-key";
import { reserveWorkspaceBudget } from "@/lib/ai/budget-guard";
import { settleAiUsage } from "@/lib/usage/log-usage";
import { estimateModelCostUsd } from "@/lib/usage/model-pricing";
import { billedUsage, maxTextTokens, refusedWithoutBilling, retryUnbilledRefusals } from "@/lib/ai/call-cost";
import type { ReportSection, AssessmentDomain } from "./types";
import { apiErrorMessage } from "@/lib/api-error-message";

const PROSE_MODEL = "claude-haiku-4-5-20251001";
const PROSE_MAX_OUTPUT_TOKENS = 400;
// The least held per section on Haiku 4.5 ($1/$5 per MTok): ~2,000 input
// tokens and the output cap. The real cost replaces it when the call finishes.
const PROSE_SECTION_ESTIMATE_USD = 0.004;

/** What to hold for one section: its worst case, and never under the floor. */
function sectionHoldUsd(systemPrompt: string, userPrompt: string): number {
  return Math.max(
    PROSE_SECTION_ESTIMATE_USD,
    estimateModelCostUsd(PROSE_MODEL, maxTextTokens(systemPrompt, userPrompt), PROSE_MAX_OUTPUT_TOKENS),
  );
}

export interface EnhanceProseArgs {
  domain: AssessmentDomain;
  sections: ReportSection[];
  /**
   * The caller's workspace, kept for the signature. The budget is always
   * held against the workspace that owns the resolved key (it pays), so null
   * does not skip the check.
   */
  workspaceId: string | null;
  /** User who triggered the generation — used to fetch their BYOK key. */
  userId: string;
  /** A server-owned pilot receipt already holds this operation's maximum. */
  pilotAccounting?: boolean;
  /**
   * Runs before every request to the provider, repeats included, and returns
   * how many milliseconds the request may take. If it throws, nothing more is
   * sent: the other sections keep their original text, or if nothing was sent
   * at all the error is thrown on.
   */
  beforeRequest?: () => Promise<number>;
  /** The key from `resolveProseKey`, or null for none. Left out: looked up here. */
  key?: ProseKey | null;
}

export type ProseKey = Awaited<ReturnType<typeof resolveWorkspaceAiKey>>;

/** The workspace's own Anthropic key, or null when it has none to use. */
export async function resolveProseKey(userId: string): Promise<ProseKey | null> {
  try {
    return await resolveWorkspaceAiKey(userId, "ANTHROPIC");
  } catch {
    return null;
  }
}

export interface EnhanceProseResult {
  sections: ReportSection[];
  /** True iff every section was successfully rewritten by the model. */
  enhanced: boolean;
  /** Reason returned to the caller when `enhanced=false`. */
  degradedReason?: string;
  /**
   * What these calls count against the budget, the same figure the workspace
   * hold is settled at: billed usage, plus each section's hold where the cost
   * is unknown (a failure that may be billed, or unusable usage). Null when no
   * call ran.
   */
  costUsd: number | null;
  /** The part of `costUsd` that is only held, because its cost is unknown. */
  uncertainUsd?: number;
  /** Wall-clock ms for the AI call; null when no call ran. */
  latencyMs: number | null;
  modelUsed: string | null;
}

const DOMAIN_TONE: Record<AssessmentDomain, string> = {
  WATER:
    "IICRC S500:2021 water-damage restoration assessor for an Australian insurer",
  MOULD: "IICRC S520:2024 mould remediation Indoor Environmental Professional",
  BIOHAZARD: "IICRC S540:2023 trauma & biohazard remediation lead in Australia",
  FIRE_SMOKE: "IICRC S700:2025 fire & smoke damage restoration assessor",
  STORM:
    "Australian storm-damage restoration assessor (S500:2021 + NCC Vol 2 Part 3.5)",
  HVAC: "NADCA ACR 2021 + AS/NZS 3666 HVAC hygiene assessor",
  AUSTRALIAN_COMPLIANCE:
    "Australian compliance lead (WHS Act 2011, GICOP 2020, Privacy Act 1988, Fair Work Act 2009)",
};

const SYSTEM_PROMPT_BASE = `You are rewriting one section of a professional restoration-assessment report for an Australian insurer.

Hard rules:
1. Output ONLY a JSON object: {"body": "..."} — no prose, no code fences.
2. Australian English (metres, colour, organisation, programme).
3. 2–5 sentences, 60–180 words. No bullet lists in this rewrite — flowing prose only.
4. Preserve every standards reference shown in the input citations array EXACTLY (e.g. "IICRC S500:2021 §13.2"). You may quote the section number inline.
5. Never invent new standards references, certifications, postcodes, equipment models, or quantitative readings. If a number is not in the input, do not introduce one.
6. Never change the technical conclusion. If the input states "Cat 3 black water", you must not soften to "potentially contaminated".
7. Do not include cost figures unless they appear verbatim in the input body.
8. If the input body is already prose-quality and you have nothing to add, return it unchanged.`;

interface ParsedSection {
  body: string;
}

function buildUserPayload(section: ReportSection): string {
  return JSON.stringify(
    {
      heading: section.heading,
      currentBody: section.body,
      citations: (section.citations ?? []).map((c) => ({
        standard: c.standard,
        section: c.section,
        note: c.note,
      })),
    },
    null,
    2,
  );
}

function tryParseBody(raw: string): ParsedSection | null {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed.body === "string" && parsed.body.length > 0) {
      return { body: parsed.body };
    }
  } catch {
    // fall through
  }
  return null;
}

export async function enhanceReportProse(
  args: EnhanceProseArgs,
): Promise<EnhanceProseResult> {
  const original = args.sections;

  // 1. Resolve the workspace's own BYOK Anthropic key (RA-6963, P1). Never the
  // platform ANTHROPIC_API_KEY. No key (NoWorkspaceKeyError) degrades to the
  // original sections, exactly as before — no HTTP change.
  const key = args.key === undefined ? await resolveProseKey(args.userId) : args.key;
  if (!key) {
    return {
      sections: original,
      enhanced: false,
      degradedReason: "NO_API_KEY",
      costUsd: null,
      latencyMs: null,
      modelUsed: null,
    };
  }

  const { apiKey, workspaceId: keyWorkspaceId } = key;

  // 2. Reserve the most these rewrites can cost against the workspace that
  // owns the key (it pays), so the daily budget can't be overrun. Skipped for
  // pilot accounting and when there is nothing to rewrite.
  const startedAt = Date.now();
  const tone = DOMAIN_TONE[args.domain] ?? "restoration assessor";
  const systemPrompt = `You are a ${tone}. ${SYSTEM_PROMPT_BASE}`;
  const calls = original.map((section) => {
    const userPrompt = `Rewrite this report section per the rules. Input:\n\n${buildUserPayload(section)}`;
    return { section, userPrompt, holdUsd: sectionHoldUsd(systemPrompt, userPrompt) };
  });
  let reservationId: string | null = null;
  if (!args.pilotAccounting && original.length > 0) {
    const budget = await reserveWorkspaceBudget({
      workspaceId: keyWorkspaceId,
      estimatedCostUsd: calls.reduce((sum, c) => sum + c.holdUsd, 0),
      provider: "ANTHROPIC",
      model: PROSE_MODEL,
      taskType: "assessment_prose",
    });
    if (!budget.ok) {
      return {
        sections: original,
        enhanced: false,
        degradedReason:
          budget.reason === "check_unavailable"
            ? `BUDGET_UNAVAILABLE: ${apiErrorMessage(budget.error)}`
            : `BUDGET_EXCEEDED: ${apiErrorMessage(budget.error)}`,
        costUsd: null,
        latencyMs: null,
        modelUsed: null,
      };
    }
    reservationId = budget.reservationId;
  }

  // One attempt per hold: retryUnbilledRefusals repeats only unbilled refusals.
  const client = new Anthropic({ apiKey, maxRetries: 0 });

  const start = Date.now();
  const enhanced: ReportSection[] = [];
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let billedUsd = 0;
  let allOk = true;
  // Sections whose cost is unknown: a failure that may still have been
  // billed, or a reply whose usage cannot prove what it cost.
  let uncertainUsd = 0;

  let sent = false;
  let stopped = false;

  for (const { section, userPrompt, holdUsd } of calls) {
    if (stopped) {
      enhanced.push(section);
      continue;
    }
    let counted = false;
    try {
      const message = await retryUnbilledRefusals(async () => {
        let timeout: number | undefined;
        try {
          timeout = await args.beforeRequest?.();
        } catch (err) {
          stopped = true;
          throw err;
        }
        sent = true;
        return client.messages.create({
          model: PROSE_MODEL,
          max_tokens: PROSE_MAX_OUTPUT_TOKENS,
          system: systemPrompt,
          messages: [
            {
              role: "user",
              content: userPrompt,
            },
          ],
        }, timeout === undefined
          ? undefined
          // `timeout` ends when the reply starts; the signal covers all of it.
          : { timeout, signal: AbortSignal.timeout(timeout) });
      });
      const billed = billedUsage(message.usage);
      if (billed) {
        totalInputTokens += billed.inputTokens;
        totalOutputTokens += billed.outputTokens;
        billedUsd += estimateModelCostUsd(PROSE_MODEL, billed.inputTokens, billed.outputTokens);
      } else {
        uncertainUsd += holdUsd;
      }
      counted = true;
      const textBlock = message.content.find((b) => b.type === "text");
      const raw = textBlock && textBlock.type === "text" ? textBlock.text : "";
      const parsed = tryParseBody(raw);
      if (parsed) {
        enhanced.push({ ...section, body: parsed.body });
      } else {
        // Fall back to original on parse failure for THIS section only;
        // continue to enhance the rest. Mark the overall result as degraded.
        enhanced.push(section);
        allOk = false;
      }
    } catch (err) {
      if (stopped && !sent) throw err;
      // Stopped here, this section's request was not sent, or was refused. A
      // reply that cannot be read has its cost already.
      if (!counted && !stopped && !refusedWithoutBilling(err)) uncertainUsd += holdUsd;
      console.error("[ai-prose] section enhancement failed", err);
      enhanced.push(section);
      allOk = false;
    }
  }

  const latencyMs = Date.now() - start;
  // Real usage replaces the reserved estimate, plus the hold for any section
  // whose cost is unknown. The receipt gets the same figure (RA-9232).
  const costUsd = billedUsd + uncertainUsd;
  if (reservationId) {
    await settleAiUsage(reservationId, {
      workspaceId: keyWorkspaceId,
      provider: "ANTHROPIC",
      model: PROSE_MODEL,
      taskType: "assessment_prose",
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      estimatedCostUsd: costUsd,
      latencyMs: Date.now() - startedAt,
      success: allOk,
      errorType: allOk ? undefined : "PARTIAL_PARSE_FAIL",
    });
  }

  return {
    sections: enhanced,
    enhanced: allOk,
    degradedReason: allOk ? undefined : "PARTIAL_PARSE_FAIL",
    costUsd,
    uncertainUsd,
    latencyMs,
    modelUsed: PROSE_MODEL,
  };
}
