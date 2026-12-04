/**
 * RA-8908 — standards embeddings run on the business's own OpenAI key or not at
 * all. There is no platform fallback for a customer request.
 */
import {
  NoWorkspaceKeyError,
  resolveWorkspaceAiKey,
} from "@/lib/ai/resolve-workspace-ai-key";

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
