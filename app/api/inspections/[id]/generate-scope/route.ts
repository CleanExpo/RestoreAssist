/**
 * POST /api/inspections/[id]/generate-scope
 *
 * Streaming Claude API scope narrative generator.
 * Produces an IICRC-cited scope of works from inspection data.
 *
 * Response: text/event-stream
 *   data: { type: "delta", text: "..." }
 *   data: { type: "done", scopeItemIds: string[], usage: { inputTokens, outputTokens } }
 *   data: { type: "error", error: "..." }
 *
 * Body: {
 *   model?: "claude-opus-4-6" | "claude-sonnet-4-6"   // default: sonnet (cost)
 *   stream?: boolean                                     // default: true
 *   affectedAreaM2: number                              // required for scope completeness
 *   affectedRooms?: string[]
 *   lossSourceDescription?: string
 *   claimType?: "water_damage" | "fire_smoke" | "storm" | "mould" | "contents"  // default: water_damage (single)
 *             | "biohazard" | "odour" | "carpet" | "hvac" | "asbestos"          // RA-278 new claim types
 *   claimTypes?: string[]   // multi-loss: ["water_damage","fire_smoke"]. Overrides claimType when provided.
 * }
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { apiError, fromException } from "@/lib/api-errors";
import { prisma } from "@/lib/prisma";
import {
  buildScopeUserMessage,
  type MoistureReadingInput,
  type EquipmentItemInput,
} from "@/lib/scope-narrative-prompts";
import {
  isProgressReading,
  pickReferenceReadings,
  readingGoalStatus,
} from "@/lib/iicrc-dry-standards";
import { safeRetrieveSimilarJobs } from "@/lib/ai/rag-context";
import { canSeeMoney } from "@/lib/auth/redact-money";
import { assertInspectionAssignedWrite } from "@/lib/auth/assert-tenancy";
import { getEffectiveSubscription } from "@/lib/organization-credits";
import {
  getClaimTypePrompt,
  getMultiClaimPrompt,
  type ClaimType,
} from "@/lib/ai/claim-type-prompts";
import { generateScopeStream } from "@/lib/services/ai/generate-scope";
import {
  resolveWorkspaceAiKey,
  NoWorkspaceKeyError,
} from "@/lib/ai/resolve-workspace-ai-key";
import { determineScopeItems } from "@/lib/nir-scope-determination";
import { assessS500IntakeComplete } from "@/lib/compliance/s500-intake-gate";

// D-030: marks the rows this route writes, the only rows a regenerate replaces.
const AI_SCOPE_SOURCE = "ai_generate_scope";

function clauseRefForGeneratedTitle(
  title: string,
  determined: ReturnType<typeof determineScopeItems>,
): string | null {
  const itemType = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .slice(0, 50);
  const match =
    determined.find((item) => item.itemType === itemType) ??
    determined.find(
      (item) => item.description.toLowerCase() === title.toLowerCase(),
    );
  return match?.clauseRefs?.[0] ?? null;
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const ALLOWED_SUBSCRIPTION_STATUSES = ["TRIAL", "ACTIVE", "LIFETIME"];

    // The business's plan, not the caller's own row: a technician or manager
    // works under the owner's subscription (getEffectiveSubscription resolves
    // the organisation owner; a user with no organisation reads their own).
    const user = await getEffectiveSubscription(session.user.id);

    if (!user) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "User not found",
        status: 404,
      });
    }

    if (
      !ALLOWED_SUBSCRIPTION_STATUSES.includes(user.subscriptionStatus ?? "")
    ) {
      return apiError(request, {
        code: "PAYMENT_REQUIRED",
        message: "Active subscription required",
        status: 402,
      });
    }

    const { id: inspectionId } = await context.params;
    const body = await request.json();

    // Allowlist model IDs — prevents cost manipulation via expensive/arbitrary model names
    const ALLOWED_MODELS = ["claude-sonnet-4-6", "claude-haiku-4-5"] as const;
    const rawModel = body.model ?? "claude-sonnet-4-6";
    if (!ALLOWED_MODELS.includes(rawModel)) {
      return apiError(request, {
        code: "VALIDATION",
        message: `model must be one of: ${ALLOWED_MODELS.join(", ")}`,
        status: 400,
      });
    }

    const {
      model = "claude-sonnet-4-6",
      affectedAreaM2,
      affectedRooms,
      lossSourceDescription,
      claimType = "water_damage",
      claimTypes: claimTypesRaw,
    } = body as {
      model?: string;
      affectedAreaM2: number;
      affectedRooms?: string[];
      lossSourceDescription?: string;
      claimType?: ClaimType;
      claimTypes?: string[];
    };

    // Resolve effective claim type(s): claimTypes[] overrides single claimType
    const effectiveClaimTypes: string[] =
      Array.isArray(claimTypesRaw) && claimTypesRaw.length > 0
        ? claimTypesRaw
        : [claimType];
    const isMultiClaim = effectiveClaimTypes.length > 1;

    if (!affectedAreaM2 || affectedAreaM2 <= 0) {
      return apiError(request, {
        code: "VALIDATION",
        message: "affectedAreaM2 is required",
        status: 400,
      });
    }

    // The office's reach, plus the technician assigned to the job (D-028).
    const write = await assertInspectionAssignedWrite(session, inspectionId);
    if (!write.ok) {
      return apiError(request, {
        code: write.status === 401 ? "UNAUTHORIZED" : "NOT_FOUND",
        message: write.status === 401 ? "Unauthorized" : "Inspection not found",
        status: write.status === 401 ? 401 : 404,
      });
    }

    // Load full inspection with all related data
    const inspection = await prisma.inspection.findFirst({
      where: write.data.inspectionManyWhere,
      include: {
        moistureReadings: {
          orderBy: { createdAt: "desc" },
          select: {
            location: true,
            surfaceType: true,
            moistureLevel: true,
            isBaseline: true,
            unit: true,
            invalidatedAt: true,
            recordedAt: true,
            createdAt: true,
          },
        },
        // RA-1383 (M-7): EnvironmentalData is now a time-series. Use the most
        // recent reading for scope generation.
        environmentalData: {
          orderBy: { recordedAt: "desc" },
          take: 1,
          select: {
            ambientTemperature: true,
            humidityLevel: true,
            dewPoint: true,
          },
        },
        classifications: {
          orderBy: { createdAt: "desc" },
          take: 1,
          select: {
            category: true,
            class: true,
          },
        },
        scopeItems: {
          where: { autoDetermined: true },
          orderBy: { createdAt: "asc" },
          select: {
            autoDetermined: true,
            quantity: true,
            description: true,
            justification: true,
            specification: true,
          },
        },
        // RA-8540: the only mould condition the scope writer may use is the
        // one a human assessor recorded.
        mouldRemediationAssessment: {
          select: { mouldConditionLevel: true },
        },
      },
    });

    if (!inspection) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }

    if (effectiveClaimTypes.includes("water_damage")) {
      const intake = await assessS500IntakeComplete(
        prisma,
        inspectionId,
        inspection.reportId,
      );
      if (!intake.ok) {
        return apiError(request, {
          code: "VALIDATION",
          message:
            "Complete water Category/Class and loss timeline on the report before generating scope (IICRC S500 intake).",
          status: 422,
          fields: Object.fromEntries(
            intake.gaps.map((g) => [g, "Required before scope generation"]),
          ),
        });
      }
    }

    const classification = inspection.classifications[0];
    if (!classification) {
      return apiError(request, {
        code: "VALIDATION",
        message: "No classification found. Run equipment calculator first.",
        status: 400,
      });
    }

    // Build moisture readings input
    // RA-8508: the goal is the job's reference reading for the material where
    // one was recorded; otherwise a guide value, labelled as such in the prompt.
    const references = pickReferenceReadings(inspection.moistureReadings);
    const moistureInputs: MoistureReadingInput[] = inspection.moistureReadings
      .filter(isProgressReading)
      .map((r) => {
        const { goal, status } = readingGoalStatus(r, references);
        return {
          location: r.location,
          surfaceType: r.surfaceType,
          moistureLevel: r.moistureLevel,
          target: goal.target,
          targetBasis: goal.basis,
          status: status.toUpperCase() as "DRY" | "DRYING" | "WET",
        };
      });

    // Build equipment input from ScopeItems
    const equipmentInputs: EquipmentItemInput[] = inspection.scopeItems
      .filter((s) => s.autoDetermined && s.quantity)
      .map((s) => ({
        label: s.description.split(" — ")[0],
        quantity: s.quantity ?? 1,
        iicrcReference:
          s.justification?.match(/IICRC S500:(?:2021|2025) §[\d.]+/)?.[0] ??
          "IICRC S500:2021",
        justification: s.justification ?? s.description,
        estimatedAmpsTotal: parseFloat(
          s.specification?.match(/(\d+\.?\d*)A total/)?.[1] ?? "0",
        ),
      }));

    const totalAmps = equipmentInputs.reduce(
      (sum, e) => sum + e.estimatedAmpsTotal,
      0,
    );

    // Construct user message
    const userMessage = buildScopeUserMessage({
      propertyAddress: inspection.propertyAddress,
      inspectionDate: inspection.inspectionDate?.toISOString() ?? null,
      damageCategory: `CAT_${classification.category}`,
      damageClass: `CLASS_${classification.class}`,
      lossSourceIdentified: lossSourceDescription !== undefined,
      lossSourceDescription,
      affectedAreaM2,
      affectedRooms,
      moistureReadings: moistureInputs,
      environmentalData: inspection.environmentalData[0]
        ? {
            temperature: inspection.environmentalData[0].ambientTemperature,
            humidity: inspection.environmentalData[0].humidityLevel,
            dewPoint: inspection.environmentalData[0].dewPoint ?? undefined,
          }
        : undefined,
      equipment: equipmentInputs,
      totalEstimatedAmps: parseFloat(totalAmps.toFixed(2)),
    });

    // ============================================================
    // RAG: retrieve similar historical jobs for context
    // ============================================================
    const ragResult = await safeRetrieveSimilarJobs({
      tenantId: session.user.id,
      claimType: `CAT_${classification.category}`,
      waterCategory: parseInt(classification.category, 10) || undefined,
      waterClass: parseInt(classification.class, 10) || undefined,
      description: lossSourceDescription ?? inspection.propertyAddress,
      suburb: inspection.propertyAddress.split(",").slice(-2, -1)[0]?.trim(),
      withPrices: await canSeeMoney(session),
    });
    // Build claim-type-aware system prompt, injecting RAG context when available
    const promptOptions = {
      damageCategory: parseInt(classification.category, 10) || undefined,
      damageClass: parseInt(classification.class, 10) || undefined,
      ragContext: ragResult.jobCount > 0 ? ragResult.contextPrompt : undefined,
      recordedMouldCondition:
        inspection.mouldRemediationAssessment?.mouldConditionLevel ?? null,
    };
    const effectiveSystemPrompt = isMultiClaim
      ? getMultiClaimPrompt(effectiveClaimTypes, promptOptions)
      : getClaimTypePrompt(effectiveClaimTypes[0] as ClaimType, promptOptions);

    // ============================================================
    // RA-6971 (BYOK, P1) — resolve the workspace's own Anthropic key and pass
    // it through to generateScopeStream; never spend the platform
    // ANTHROPIC_API_KEY on a client's scope generation. Resolve BEFORE opening
    // the ReadableStream so a missing key is a clean 402 JSON response, not a
    // mid-stream error event (chatbot sibling pattern).
    // ============================================================
    let anthropicApiKey: string;
    try {
      anthropicApiKey = (
        await resolveWorkspaceAiKey(session.user.id, "ANTHROPIC")
      ).apiKey;
    } catch (err) {
      if (err instanceof NoWorkspaceKeyError) {
        return apiError(request, {
          code: "PAYMENT_REQUIRED",
          message: err.message,
          status: 402,
        });
      }
      throw err;
    }

    // ============================================================
    // Pre-stream gateway call: open upstream stream BEFORE we hand the client
    // a ReadableStream. Lets us map KEY_MISSING / RATE_LIMITED /
    // MODEL_OVERLOADED to proper HTTP status codes.
    // ============================================================
    const credResult = await generateScopeStream({
      userId: session.user.id,
      apiKey: anthropicApiKey,
      systemPrompt: effectiveSystemPrompt,
      userMessage,
      model,
    });
    if (!credResult.ok) {
      console.error("[GenerateScope]", {
        inspectionId,
        userId: session.user.id,
        reason: credResult.reason,
        detail: credResult.detail,
      });
      const status =
        credResult.reason === "KEY_MISSING"
          ? 402
          : credResult.reason === "RATE_LIMITED"
            ? 429
            : credResult.reason === "MODEL_OVERLOADED"
              ? 503
              : 500;
      const headers: Record<string, string> =
        credResult.retryAfterMs != null
          ? { "Retry-After": String(Math.ceil(credResult.retryAfterMs / 1000)) }
          : {};
      return NextResponse.json(
        { error: credResult.reason, detail: credResult.detail },
        { status, headers },
      );
    }
    const anthropicStream = credResult.data;

    // ============================================================
    // Streaming response
    // ============================================================
    const encoder = new TextEncoder();
    let accumulatedText = "";
    let usageData: { inputTokens: number; outputTokens: number } | undefined;

    // RA-1304 — track the upstream Anthropic stream + a client-disconnect
    // flag so we can abort token generation when the client bails. Without
    // this, the server keeps consuming tokens from Anthropic (billed) with
    // no listener on the other end.
    let anthropicStreamRef: typeof anthropicStream | null = null;
    let clientDisconnected = false;

    const stream = new ReadableStream({
      // RA-1304 — Next.js / the runtime calls cancel() when the client
      // disconnects (browser closes, user navigates away, network drop).
      // Flip the flag + abort the upstream Anthropic stream. The main
      // loop checks the flag every event and exits cleanly.
      cancel() {
        clientDisconnected = true;
        try {
          (anthropicStreamRef as any)?.abort?.();
          console.log(
            "[generate-scope] Client disconnected — upstream Anthropic stream aborted",
          );
        } catch {
          /* best effort */
        }
      },
      async start(controller) {
        try {
          anthropicStreamRef = anthropicStream;

          for await (const event of anthropicStream) {
            // Bail early if the client disconnected — saves Anthropic tokens
            // on the remainder of the stream.
            if (clientDisconnected) {
              try {
                (anthropicStream as any).abort?.();
              } catch {
                /* best effort */
              }
              break;
            }
            if (
              event.type === "content_block_delta" &&
              event.delta.type === "text_delta"
            ) {
              const text = event.delta.text;
              accumulatedText += text;
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ type: "delta", text })}\n\n`,
                ),
              );
            }
            if (event.type === "message_delta" && event.usage) {
              usageData = {
                inputTokens: usageData?.inputTokens ?? 0, // preserve from message_start
                outputTokens: event.usage.output_tokens,
              };
            }
            if (event.type === "message_start" && event.message.usage) {
              usageData = {
                inputTokens: event.message.usage.input_tokens,
                outputTokens: usageData?.outputTokens ?? 0, // preserve from message_delta if already set
              };
            }
          }

          // Log usage event for billing metering
          if (usageData) {
            // Per-model USD pricing (Anthropic listed rates, as of 2025)
            const isOpus = model.includes("opus");
            const inputUnitCost = isOpus ? 0.000005 : 0.000003; // $5 or $3 per M input tokens
            const outputUnitCost = isOpus ? 0.000025 : 0.000015; // $25 or $15 per M output tokens
            const inputCost = usageData.inputTokens * inputUnitCost;
            const outputCost = usageData.outputTokens * outputUnitCost;
            const totalCost = inputCost + outputCost;
            await prisma.usageEvent
              .create({
                data: {
                  userId: session.user.id,
                  inspectionId,
                  eventType: "AI_ASSISTANT_QUERY",
                  eventData: JSON.stringify({
                    feature: "scope_generation",
                    model,
                    inputTokens: usageData.inputTokens,
                    outputTokens: usageData.outputTokens,
                  }),
                  unitCost: outputUnitCost, // per output token (dominant cost)
                  units: usageData.outputTokens,
                  totalCost,
                  currency: "USD",
                },
              })
              .catch((e) =>
                console.warn("[generate-scope] Usage log failed:", e),
              );
          }

          // Parse generated scope into ScopeItem records (atomic swap)
          const savedScopeItemIds: string[] = [];
          try {
            // Extract numbered sections from the generated markdown
            const sectionMatches = accumulatedText.matchAll(
              /^#{1,3}\s*\d+[.)]\s+(.+)$/gm,
            );
            const sectionTitles = Array.from(sectionMatches).map((m) =>
              m[1].trim(),
            );

            if (sectionTitles.length > 0) {
              // Build replacement payloads in memory first (no side-effects yet)
              const iicrcPattern = /IICRC S\d+:\d{4} §[\d.]+/;
              // RA-7609: stamp clauseRef from determineScopeItems, not from the
              // AI narrative. Justification stays the existing workaround text
              // until every reader of that field has been checked.
              const determinedScopeItems = determineScopeItems({
                category: classification.category,
                class: classification.class,
                waterSource: lossSourceDescription || "Clean Water",
                affectedAreas: [
                  {
                    roomZoneId: affectedRooms?.[0] ?? "default",
                    affectedSquareFootage: affectedAreaM2,
                    surfaceType: inspection.moistureReadings[0]?.surfaceType,
                    moistureLevel: inspection.moistureReadings[0]?.moistureLevel,
                  },
                ],
                environmentalData: inspection.environmentalData[0]
                  ? {
                      ambientTemperature:
                        inspection.environmentalData[0].ambientTemperature,
                      humidityLevel:
                        inspection.environmentalData[0].humidityLevel,
                    }
                  : undefined,
              });
              const newItems = sectionTitles.map((title) => {
                // Use a static pattern to avoid RegExp-from-variable ReDoS risk
                const titleFragment = title.slice(0, 20);
                const contextStart = accumulatedText.indexOf(titleFragment);
                const contextSlice =
                  contextStart >= 0
                    ? accumulatedText.slice(contextStart, contextStart + 300)
                    : "";
                const iicrcRef = contextSlice.match(iicrcPattern)?.[0];
                return {
                  inspectionId,
                  itemType: title
                    .toLowerCase()
                    .replace(/[^a-z0-9]+/g, "_")
                    .slice(0, 50),
                  description: title,
                  autoDetermined: false,
                  source: AI_SCOPE_SOURCE,
                  justification: iicrcRef ?? "AI-generated per IICRC S500:2021",
                  clauseRef: clauseRefForGeneratedTitle(
                    title,
                    determinedScopeItems,
                  ),
                  isRequired: true,
                  isSelected: true,
                };
              });

              // Pre-generate IDs so createMany returns deterministic IDs without N+1 queries
              const { randomUUID } = await import("crypto");
              const newItemsWithIds = newItems.map((item) => ({
                id: randomUUID(),
                ...item,
              }));

              // Atomic: delete stale items and bulk-insert new ones in one transaction.
              // D-030: only rows this generator wrote are stale. A technician's
              // own items are also autoDetermined:false and must survive.
              await prisma.$transaction(async (tx) => {
                await tx.scopeItem.deleteMany({
                  where: {
                    inspectionId,
                    autoDetermined: false,
                    source: AI_SCOPE_SOURCE,
                  },
                });
                await tx.scopeItem.createMany({ data: newItemsWithIds });
              });
              savedScopeItemIds.push(...newItemsWithIds.map((i) => i.id));
            }
          } catch (parseErr) {
            console.warn("[generate-scope] ScopeItem parse failed:", parseErr);
            throw parseErr; // surface so the SSE error event fires and DB stays consistent
          }

          // Persist generated narrative so the page can restore it on reload
          if (accumulatedText) {
            await prisma.inspection
              .update({
                where: { id: inspectionId },
                data: { generatedNarrative: accumulatedText } as any,
              })
              .catch((e) =>
                console.warn("[generate-scope] Narrative persist failed:", e),
              );
          }

          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                type: "done",
                scopeItemIds: savedScopeItemIds,
                usage: usageData,
              })}\n\n`,
            ),
          );
          controller.close();
        } catch (streamErr) {
          console.error("[generate-scope stream]", streamErr);
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ type: "error", error: "Stream failed" })}\n\n`,
            ),
          );
          controller.close();
        }
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  } catch (error) {
    return fromException(request, error, { stage: "generate-scope" });
  }
}
