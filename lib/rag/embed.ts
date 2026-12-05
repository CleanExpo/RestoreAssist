/**
 * RA-434: Text embedding utility using OpenAI text-embedding-3-small.
 * 1536-dimension vectors stored in IicrcChunk.embedding (pgvector).
 */
import OpenAI from "openai";

/**
 * RA-8908: every call names the key that pays for it. The SDK would read the
 * environment if given none, so an empty key is refused here.
 */
function client(apiKey: string): OpenAI {
  if (!apiKey) throw new Error("Embedding requires an explicit API key");
  return new OpenAI({ apiKey });
}

export const EMBEDDING_MODEL = "text-embedding-3-small";
export const EMBEDDING_DIMENSIONS = 1536;

/**
 * Embed a single text string. Returns a 1536-dimension float array.
 */
export async function embedText(
  text: string,
  apiKey: string,
): Promise<number[]> {
  const response = await client(apiKey).embeddings.create({
    model: EMBEDDING_MODEL,
    input: text.trim().slice(0, 8191),
    dimensions: EMBEDDING_DIMENSIONS,
  });
  return response.data[0].embedding;
}

/**
 * Embed multiple texts in one batch API call (max 2048 inputs).
 * Returns embeddings in the same order as the input array.
 */
export async function embedBatch(
  texts: string[],
  apiKey: string,
): Promise<number[][]> {
  if (texts.length === 0) return [];
  const response = await client(apiKey).embeddings.create({
    model: EMBEDDING_MODEL,
    input: texts.map((t) => t.trim().slice(0, 8191)),
    dimensions: EMBEDDING_DIMENSIONS,
  });
  return response.data
    .sort((a, b) => a.index - b.index)
    .map((r) => r.embedding);
}
