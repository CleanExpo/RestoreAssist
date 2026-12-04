/**
 * RA-8908 — the key for a report action that may spend the platform key.
 *
 * The business's own key comes first and moves no credit here. Without one, the
 * platform grant in `platform-trial-credential` decides: listed surface,
 * eligible trial, one credit taken before the key is returned.
 */
import { NextResponse, type NextRequest } from "next/server";
import { apiError } from "@/lib/api-errors";
import {
  noWorkspaceKeyErrorForUser,
  NoWorkspaceKeyError,
  resolveWorkspaceAiKey,
  type ResolvedWorkspaceAiKey,
} from "@/lib/ai/resolve-workspace-ai-key";
import {
  ReportAiGrantRefusedError,
  takePlatformReportGrant,
  type PlatformKeySurface,
} from "@/lib/ai/platform-trial-credential";

export interface ReportAiKey extends ResolvedWorkspaceAiKey {
  /** A report credit was already taken for this call: do not charge again. */
  charged: boolean;
  /** Platform embedding key that came with a grant; null for an own key. */
  embeddingApiKey: string | null;
  /** Return the credit taken here, once. Does nothing for an own key. */
  refund(): Promise<void>;
}

export async function takeReportAiKey(
  request: NextRequest,
  userId: string,
  surface: PlatformKeySurface,
): Promise<ReportAiKey> {
  try {
    const own = await resolveWorkspaceAiKey(userId, "ANTHROPIC");
    return {
      ...own,
      charged: false,
      embeddingApiKey: null,
      refund: async () => {},
    };
  } catch (error) {
    if (!(error instanceof NoWorkspaceKeyError)) throw error;
  }

  const grant = await takePlatformReportGrant(request, userId, surface);
  if (!grant) throw await noWorkspaceKeyErrorForUser(userId, "ANTHROPIC");
  return {
    workspaceId: "platform-trial",
    apiKey: grant.apiKey,
    source: "platform",
    charged: true,
    embeddingApiKey: grant.embeddingApiKey,
    refund: grant.refund,
  };
}

/** The response for a refused key, or null when `error` is something else. */
export function reportAiKeyRefusal(
  request: NextRequest,
  error: unknown,
): NextResponse | null {
  if (error instanceof NoWorkspaceKeyError) {
    return apiError(request, {
      code: "PAYMENT_REQUIRED",
      message: error.message,
      status: 402,
    });
  }
  if (error instanceof ReportAiGrantRefusedError) {
    return (
      error.response ??
      NextResponse.json(
        { error: error.message, upgradeRequired: true },
        { status: 402 },
      )
    );
  }
  return null;
}

/** The business's own OpenAI key for standards embeddings, or null. */
export async function resolveOwnEmbeddingKey(
  userId: string,
): Promise<string | null> {
  try {
    return (await resolveWorkspaceAiKey(userId, "OPENAI")).apiKey;
  } catch (error) {
    if (error instanceof NoWorkspaceKeyError) return null;
    throw error;
  }
}
