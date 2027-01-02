import { ownsRecord } from "@/lib/auth/own-records";
import { NextRequest } from "next/server";
import { getServerSession } from "next-auth";
import { Prisma } from "@prisma/client";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { applyRateLimit } from "@/lib/rate-limiter";
import { apiError, fromException } from "@/lib/api-errors";
import {
  invokeClaudeCloud,
  type TeacherTurn,
} from "@/lib/live-teacher/claude-cloud";
import {
  invokeGeminiCloud,
  invokeOpenRouterCloud,
} from "@/lib/live-teacher/openrouter-cloud";
import { buildTeacherContext } from "@/lib/live-teacher/build-teacher-context";
import { getProviderCredentials } from "@/lib/workspace/provider-connections";
import {
  resolveWorkspaceAiKey,
  NoWorkspaceKeyError,
} from "@/lib/ai/resolve-workspace-ai-key";
import { requireAddon } from "@/lib/entitlements";
import { AI_COPILOT_SKU } from "@/lib/billing/ai-copilot-addon";
import { hasActiveSubscription } from "@/lib/billing/subscription-gate";

// POST — stream an SSE response for a user utterance turn
// Rule 1: getServerSession required
// Rule 10: rate-limit 120 req/min keyed on session.user.id

interface TurnBody {
  sessionId: string;
  utterance: string;
  /**
   * Inspection Sidekick text mode: restricts the turn to read-only tools so
   * every suggestion stays editable before commit. Omitted/false for voice.
   */
  readOnlyTools?: boolean;
}

function sseEvent(data: Record<string, unknown>): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

// RA-7059 — turnIndex is derived from a count()-then-insert, so two overlapping
// /turn POSTs on one session can read the same count and write colliding
// turnIndex rows (which then corrupt the audit route's orderBy: turnIndex). The
// @@unique([sessionId, turnIndex]) constraint now rejects the duplicate with
// Prisma error P2002; on that, re-derive the next index from max(turnIndex)+1
// and retry so concurrent turns land on distinct sequential indices. The normal
// non-concurrent path inserts on the first attempt and is unchanged.
const MAX_TURN_INSERT_ATTEMPTS = 3;

async function createUtteranceWithUniqueIndex(
  sessionId: string,
  startIndex: number,
  fields: {
    role: string;
    content: string;
    clauseRefs: string[];
    confidence?: number;
  },
): Promise<{ id: string; turnIndex: number }> {
  let turnIndex = startIndex;
  for (let attempt = 0; attempt < MAX_TURN_INSERT_ATTEMPTS; attempt++) {
    try {
      const row = await prisma.teacherUtterance.create({
        data: { sessionId, turnIndex, ...fields },
        select: { id: true },
      });
      return { id: row.id, turnIndex };
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === "P2002" &&
        attempt < MAX_TURN_INSERT_ATTEMPTS - 1
      ) {
        const max = await prisma.teacherUtterance.aggregate({
          where: { sessionId },
          _max: { turnIndex: true },
        });
        turnIndex = (max._max.turnIndex ?? -1) + 1;
        continue;
      }
      throw err;
    }
  }
  // Unreachable: the loop returns on success or throws on the final attempt.
  throw new Error("turnIndex assignment exhausted retries");
}

export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }

  // Rule 10: rate-limit 120 req/min per user
  const rateLimited = await applyRateLimit(request, {
    maxRequests: 120,
    windowMs: 60_000,
    key: session.user.id,
    prefix: "live-teacher-turn",
    failClosedOnUpstashError: true, // RA-6940 — fail closed on limiter-store outage
  });
  if (rateLimited) return rateLimited;

  // RA-1280 / CLAUDE.md rule 8: subscription gate. Live Teacher is the
  // single most expensive AI path (streaming, long turns). Without this
  // gate, CANCELED / PAST_DUE users could drive uncapped Anthropic spend.
  // RA-7893: an invited technician uses the business owner's plan (lifetime
  // access included).
  const hasAccess = await hasActiveSubscription(session.user.id);
  if (!hasAccess) {
    // RA-1548 — left raw: rich 402 with `upgradeRequired` sibling the client
    // reads to drive the upgrade CTA; the envelope has no slot for it.
    return new Response(
      JSON.stringify({
        error: "Active subscription required for Live Teacher",
        upgradeRequired: true,
      }),
      { status: 402, headers: { "Content-Type": "application/json" } },
    );
  }

  // Add-on gate. RestoreAssist is the CRM; the co-pilot is an $11/month bolt-on
  // (lib/billing/ai-copilot-addon.ts). Until this gate it was gated only on the
  // base subscription plus a workspace key, so any workspace that brought a key
  // used it inside the base plan.
  //
  // ORDER MATTERS, AND IT IS NOT ARBITRARY. This sits AFTER the subscription
  // check and BEFORE resolveWorkspaceAiKey, so each denial names the next thing
  // the customer actually has to do: subscribe -> buy the add-on -> add a key.
  // With the key check first, a workspace lacking both would be told to go and
  // provision an Anthropic key, and only after doing that work discover it also
  // needed the add-on.
  //
  // requireAddon() is the user-keyed guard, which is right here: the technician
  // IS the session user and their workspace owns the entitlement. The portal's
  // requireAddonForWorkspace() sibling exists for surfaces with no session.
  //
  // Its 402 carries code ADDON_REQUIRED, which is what lets the client tell this
  // apart from the BYOK 402 — see the Gate union in VoiceAssistant.tsx. Existing
  // users were grandfathered by scripts/grandfather-ai-copilot-addon.ts, merged
  // ahead of this gate.
  const addonGate = await requireAddon(session.user.id, AI_COPILOT_SKU);
  if (!addonGate.allowed) return addonGate.response;

  // RA-6963 (BYOK, P1) — Live Teacher is a customer AI workload; resolve the
  // workspace's own Anthropic key after the subscription gate and pass it into
  // invokeClaudeCloud. Never spend the platform ANTHROPIC_API_KEY. On no key,
  // return the 402 NoWorkspaceKeyError shape (chatbot sibling pattern).
  //
  // Founder ruling 17/12/2026 (BYOK): Live Teacher runs on whichever key the
  // workspace brought, in this order: Anthropic, then the workspace's own
  // Gemini API key direct to Google, then OpenRouter with the model chosen in
  // AI key settings. Anthropic first keeps existing workspaces unchanged. No
  // key at all -> 402, naming every option.
  const FALLBACK_PROVIDERS = ["ANTHROPIC", "GOOGLE", "OPENROUTER"] as const;
  type TurnProvider = (typeof FALLBACK_PROVIDERS)[number];
  let workspaceKey:
    | {
        workspaceId: string;
        apiKey: string;
        provider: TurnProvider;
        model?: string;
      }
    | undefined;
  for (const provider of FALLBACK_PROVIDERS) {
    try {
      const resolved = await resolveWorkspaceAiKey(session.user.id, provider);
      const model =
        provider === "ANTHROPIC"
          ? undefined
          : (await getProviderCredentials(resolved.workspaceId, provider))
              ?.model;
      workspaceKey = { ...resolved, provider, model };
      break;
    } catch (err) {
      if (!(err instanceof NoWorkspaceKeyError)) {
        return fromException(request, err, { stage: "turn-key" });
      }
    }
  }
  if (!workspaceKey) {
    return apiError(request, {
      code: "PAYMENT_REQUIRED",
      message:
        "No active Anthropic, Gemini or OpenRouter API key configured for this workspace. Add your own key in Workspace Settings -> AI Providers.",
      status: 402,
    });
  }
  // const binding so the narrowing survives into the stream callback below.
  const resolvedKey = workspaceKey;

  let body: TurnBody;
  try {
    const parsed = await request.json();
    body = (
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed
        : {}
    ) as TurnBody;
  } catch {
    return apiError(request, {
      code: "VALIDATION",
      message: "Invalid JSON",
      status: 400,
    });
  }

  if (!body.sessionId || !body.utterance?.trim()) {
    return apiError(request, {
      code: "VALIDATION",
      message: "sessionId and utterance are required",
      status: 400,
    });
  }

  // Verify session ownership (Rule 4: explicit select)
  const liveSession = await prisma.liveTeacherSession.findFirst({
    where: { id: body.sessionId, userId: session.user.id },
    select: {
      id: true,
      userId: true,
      inspectionId: true,
      jurisdiction: true,
      startedAt: true,
    },
  });

  if (
    !liveSession ||
    !(await ownsRecord(session.user.id, {
      userId: liveSession.userId,
      createdAt: liveSession.startedAt,
    }))
  ) {
    return apiError(request, {
      code: "NOT_FOUND",
      message: "Session not found",
      status: 404,
    });
  }

  // True turn count drives turnIndex — count() returns a number, not a row set,
  // so it is safe regardless of session length.
  const turnCount = await prisma.teacherUtterance.count({
    where: { sessionId: body.sessionId },
  });

  // Load only the most recent turns for the model conversation history. Bounding
  // this caps context size and AI cost on long sessions; the current utterance
  // is appended by invokeClaudeCloud's message builder. (Rule 4: explicit select.)
  const RECENT_TURN_LIMIT = 40; // ~20 exchanges of context
  const recentTurns = await prisma.teacherUtterance.findMany({
    where: { sessionId: body.sessionId },
    orderBy: { turnIndex: "desc" },
    take: RECENT_TURN_LIMIT,
    select: { role: true, content: true, clauseRefs: true },
  });
  recentTurns.reverse(); // restore chronological order for the model
  const history: TeacherTurn[] = recentTurns.map((turn) => ({
    role: turn.role as TeacherTurn["role"],
    content: turn.content,
    clauseRefs: turn.clauseRefs,
  }));

  // Derive the teaching context from real inspection data — current room, the
  // furthest-reached S500 stage, and the gaps a veteran would still close — so
  // the coach guides against where the technician actually is, not generic
  // defaults. Resilient: a missing inspection yields safe defaults.
  const context = await buildTeacherContext(
    liveSession.inspectionId,
    session.user.id,
    liveSession.jurisdiction === "NZ" ? "NZ" : "AU",
  );

  // SSE streaming via ReadableStream
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      try {
        // Persist user turn (RA-7059: collision-safe index assignment)
        const userUtterance = await createUtteranceWithUniqueIndex(
          body.sessionId,
          turnCount,
          {
            role: "user",
            content: body.utterance.trim(),
            clauseRefs: [],
          },
        );

        // Get assistant response from the real cloud client (RA-6731).
        // invokeClaudeCloud handles its own API errors (Rule 7) and returns a
        // safe fallback rather than throwing.
        const cloudInput = {
          sessionId: body.sessionId,
          context,
          history,
          userUtterance: body.utterance.trim(),
          apiKey: resolvedKey.apiKey,
          readOnlyTools: body.readOnlyTools === true,
        };
        const result =
          resolvedKey.provider === "OPENROUTER"
            ? await invokeOpenRouterCloud({
                ...cloudInput,
                model: resolvedKey.model,
              })
            : resolvedKey.provider === "GOOGLE"
              ? await invokeGeminiCloud({
                  ...cloudInput,
                  model: resolvedKey.model,
                })
              : await invokeClaudeCloud(cloudInput);

        // invokeClaudeCloud grades confidence 0–100; TeacherUtterance.confidence
        // is a 0..1 Float, so normalise before persisting/streaming.
        const confidence = result.confidence / 100;

        // Persist assistant turn first so tool-call rows can link to it. Its
        // index follows the user turn's actual (post-retry) index (RA-7059).
        const assistantUtterance = await createUtteranceWithUniqueIndex(
          body.sessionId,
          userUtterance.turnIndex + 1,
          {
            role: "assistant",
            content: result.content,
            clauseRefs: result.clauseRefs,
            confidence,
          },
        );

        // RA-1132f — persist each tool call and stream an event so the client
        // can show what the teacher did. Emitted before the token so the
        // narrative reads act-then-summarise. Forward-compatible: a client that
        // only handles token/done/error ignores these event types.
        for (const call of result.toolCalls) {
          // RA-1132f-3 — a confirm-required PROPOSAL (e.g. flag_whs_hazard) is
          // NOT executed: persist an audit row marked proposed (no compliance
          // write) and emit a tool_proposal event for the tech to confirm.
          if (call.proposed) {
            const row = await prisma.teacherToolCall.create({
              data: {
                sessionId: body.sessionId,
                utteranceId: assistantUtterance.id,
                toolName: call.name,
                args: (call.args ?? {}) as Prisma.InputJsonValue,
                result: { proposed: true } as Prisma.InputJsonValue,
              },
              select: { id: true },
            });
            controller.enqueue(
              encoder.encode(
                sseEvent({
                  type: "tool_proposal",
                  id: row.id,
                  toolName: call.name,
                  args: call.args ?? {},
                }),
              ),
            );
            continue;
          }

          const row = await prisma.teacherToolCall.create({
            data: {
              sessionId: body.sessionId,
              utteranceId: assistantUtterance.id,
              toolName: call.name,
              args: (call.args ?? {}) as Prisma.InputJsonValue,
              error: call.error,
              durationMs: call.durationMs,
              ...(call.error === undefined && call.result !== undefined
                ? { result: call.result as Prisma.InputJsonValue }
                : {}),
            },
            select: { id: true },
          });
          controller.enqueue(
            encoder.encode(
              sseEvent({
                type: "tool_call",
                id: row.id,
                toolName: call.name,
                ok: call.error === undefined,
                result: call.result ?? null,
                error: call.error ?? null,
              }),
            ),
          );
        }

        // Stream content as a single token event (non-streaming client).
        controller.enqueue(
          encoder.encode(sseEvent({ type: "token", content: result.content })),
        );

        // Stream done event
        controller.enqueue(
          encoder.encode(
            sseEvent({
              type: "done",
              utteranceId: assistantUtterance.id,
              clauseRefs: result.clauseRefs,
              confidence,
            }),
          ),
        );
      } catch (error) {
        console.error("[live-teacher/turn POST stream]", error);
        controller.enqueue(
          encoder.encode(sseEvent({ type: "error", message: "Stream error" })),
        );
      } finally {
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
}
