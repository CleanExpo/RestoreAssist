/**
 * SP-A Task 5 — Close-summary AI lifecycle hook.
 *
 * Drafts a short client-facing summary of a closed inspection. Routed
 * through `runLifecycleHook` so the §5.2 invariants (subscription gate,
 * atomic credit deduction, BYOK fallback, AuditLog) are honoured uniformly.
 *
 * Plan ref: docs/superpowers/plans/2026-05-14-sp-a-job-close.md Task 5.
 * Spec ref: docs/superpowers/specs/2026-05-14-signin-jobclose-audit-design.md §5.3.
 */
import { prisma } from "@/lib/prisma";
import { routeAiRequest } from "@/lib/ai/model-router";
import { canSeeMoney } from "@/lib/auth/redact-money";
import { getGstTreatmentForCurrency } from "@/lib/gst-rules";
import {
  inspectionInvoiceQuery,
  jobInvoiceOwnerIds,
} from "@/lib/lifecycle/inspection-invoice";
import { formatMoney } from "@/lib/locale/format";
import {
  rewriteLegacyWaterCitations,
  standardLabel,
} from "@/lib/nir-standards-mapping";
import { runLifecycleHook, type LifecycleHookResult } from "./_shared";

export interface BuildCloseSummaryArgs {
  inspectionId: string;
  /**
   * The caller. RA-8680: there is no invoice argument. The server finds the
   * job's own invoice, and reads it only when this user may see prices.
   */
  userId: string;
  orgId: string | null;
}

export interface CloseSummaryDraft {
  /** The summary text — editable by the user before the actual close. */
  text: string;
  /** The inspection number echoed for the UI to render in the card title. */
  inspectionNumber: string;
}

interface BuildInput {
  inspection: {
    id: string;
    inspectionNumber: string;
    propertyAddress: string;
    signedAt: Date | null;
    claimType: string | null;
  };
  /**
   * The job's invoice total, or null when the job has no invoice or the caller
   * may not see prices. Null means the draft is the fixed template, with no
   * total: no model writes it, so no figure can be invented into it.
   */
  invoiceCents: {
    totalIncGST: number;
    gstAmount: number;
    currency: string;
  } | null;
}

export async function buildCloseSummary(
  args: BuildCloseSummaryArgs,
): Promise<LifecycleHookResult<CloseSummaryDraft>> {
  // Hydrate the data the AI prompt + fallback both need. Single query,
  // explicit select per CLAUDE.md rule 4.
  const inspection = await prisma.inspection.findUnique({
    where: { id: args.inspectionId },
    select: {
      id: true,
      inspectionNumber: true,
      propertyAddress: true,
      signedAt: true,
      claimType: true,
      userId: true,
      createdAt: true,
      reportId: true,
    },
  });
  if (!inspection) {
    return {
      ok: false,
      code: "INTERNAL_ERROR",
      message: "Inspection not found",
    };
  }

  // RA-8680: the price is gated here, where it is read, so no caller of this
  // helper can forget the money rule. The invoice is the job's own (the same
  // lookup the close gate uses); a caller who may not see prices triggers no
  // invoice read at all.
  const mayPrice = () => canSeeMoney({ user: { id: args.userId } });
  let invoiceCents: BuildInput["invoiceCents"] = null;
  if (inspection.reportId && (await mayPrice())) {
    const inv = await prisma.invoice.findFirst({
      ...inspectionInvoiceQuery(
        inspection.id,
        inspection.reportId,
        await jobInvoiceOwnerIds(inspection),
      ),
      select: { totalIncGST: true, gstAmount: true, currency: true },
    });
    // A currency this product does not bill in is left out, never relabelled.
    if (inv && (inv.currency === "AUD" || inv.currency === "NZD")) {
      invoiceCents = inv;
    }
  }

  const input: BuildInput = { inspection, invoiceCents };
  const template = (i: BuildInput): CloseSummaryDraft => ({
    text: fallbackTemplate(i),
    inspectionNumber: i.inspection.inspectionNumber,
  });

  const result = await runLifecycleHook<BuildInput, CloseSummaryDraft>({
    feature: "close_summary",
    userId: args.userId,
    orgId: args.orgId,
    inspectionId: args.inspectionId,
    resource: { creatorId: inspection.userId, createdAt: inspection.createdAt },
    input,
    build: async ({ input: i }) => {
      const prompt = buildPrompt(i);
      const ai = await routeAiRequest(
        {
          taskType: "close_summary",
          systemPrompt: SYSTEM_PROMPT,
          userPrompt: prompt,
          maxTokens: 400,
          temperature: 0.3,
        },
        // Minimal RouterConfig — close_summary is "basic" tier so RestoreAssist AI
        // handles it; BYOK fields are placeholders, never consulted for basic.
        {
          byokModel: "claude-sonnet-4-6",
          byokApiKey: "",
        },
      );
      const text = applyCitationGuard(ai.text, i.inspection.claimType).trim();
      return {
        text,
        inspectionNumber: i.inspection.inspectionNumber,
      };
    },
    fallback: template,
    templateOnly: invoiceCents === null,
  });

  // Drafting can outlive the caller's role: ask the money rule again on the
  // way out, whichever path wrote the draft.
  if (result.ok && invoiceCents && !(await mayPrice())) {
    return { ...result, draft: template({ inspection, invoiceCents: null }) };
  }
  return result;
}

// ─── Prompt + fallback template ───────────────────────────────────────────

const SYSTEM_PROMPT = `You are RestoreAssist's close-summary assistant.
Draft a concise, client-facing summary (max 200 words) for a completed water
damage / restoration inspection in Australia. Be warm but professional.
Cite AS-IICRC S500:2025 §X.Y where relevant. Include: scope completed, the total
billed (including GST) when one is given, warranty period. Never state a
dollar amount that is not given to you. No internal jargon.`;

function buildPrompt(i: BuildInput): string {
  const signedAt = i.inspection.signedAt
    ? i.inspection.signedAt.toISOString().slice(0, 10)
    : "the inspection date";
  // Only a draft with a total is written by a model (see templateOnly).
  const total = i.invoiceCents
    ? [`Total billed (inc GST): ${formatTotal(i.invoiceCents)}`]
    : [];
  const claim = (i.inspection.claimType ?? "restoration").toLowerCase();
  return [
    `Inspection number: ${i.inspection.inspectionNumber}`,
    `Property: ${i.inspection.propertyAddress}`,
    `Completed: ${signedAt}`,
    `Claim type: ${claim}`,
    ...total,
    `Warranty: 90 days workmanship`,
    "",
    `Draft the close summary the customer will receive.`,
  ].join("\n");
}

function fallbackTemplate(i: BuildInput): string {
  const signedAt = i.inspection.signedAt
    ? i.inspection.signedAt.toISOString().slice(0, 10)
    : "[completion date pending]";
  // No invoice total (or a caller who may not see it): leave the line out. A
  // placeholder such as "[total pending]" could reach the customer unedited.
  const totalLine = i.invoiceCents
    ? [`Total billed (inc GST): ${formatTotal(i.invoiceCents)}.`]
    : [];
  return [
    `Inspection ${i.inspection.inspectionNumber} at ${i.inspection.propertyAddress} was completed on ${signedAt}.`,
    ...totalLine,
    `Workmanship is covered by a 90-day warranty from the completion date.`,
    ...waterStandardLine(i.inspection.claimType),
    `Please review and edit this summary before sending to the customer.`,
  ].join("\n\n");
}

/**
 * The standard line a draft carries: water jobs only, worded as a reference.
 * It never says the work was completed in accordance with the standard, which
 * is a compliance claim that must come from recorded evidence (rule 14). The
 * model's draft and the fixed template both ask here.
 */
function waterStandardLine(claimType: string | null): string[] {
  if (claimType?.toUpperCase() !== "WATER") return [];
  return [
    `Applicable standard: ${standardLabel("S500")} (Standard for Professional Water Damage Restoration).`,
  ];
}

function applyCitationGuard(text: string, claimType: string | null): string {
  // Founder ruling R4: a model that still writes the 2021 edition is rewritten
  // to the owner's citation before anything is shown.
  text = rewriteLegacyWaterCitations(text);
  // A water draft the model wrote without the standard gets the neutral line.
  if (text.includes("S500:")) return text;
  return [text.trimEnd(), ...waterStandardLine(claimType)].join("\n\n");
}

/** The amount as the invoice's own country writes it, with the currency named. */
function formatTotal(inv: { totalIncGST: number; currency: string }): string {
  const { country } = getGstTreatmentForCurrency(inv.currency);
  return `${formatMoney(inv.totalIncGST, country)} ${inv.currency}`;
}
