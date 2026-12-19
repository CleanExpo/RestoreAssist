/**
 * The answer block of a Claude Messages response.
 *
 * Claude Sonnet 5 and every 5.x model think by default, so a response can
 * start with one or more `thinking` blocks before the text. Reading the first
 * content block then returns the thinking block, and callers that check
 * `.type === "text"` silently get an empty answer.
 *
 * Returns the first text block, falling back to the first block or
 * undefined when content is empty.
 * https://platform.claude.com/docs/en/build-with-claude/thinking
 */
export function firstTextBlock<B extends { type: string }>(response: {
  content: B[];
}): B | undefined {
  return response.content.find((b) => b.type === "text") ?? response.content[0];
}

/** The answer text of a Claude response, or `fallback` when there is none. */
export function firstText<B extends { type: string }>(
  response: { content: B[] },
  fallback = "",
): string {
  const block = firstTextBlock(response) as
    | { type: string; text?: unknown }
    | undefined;
  return block?.type === "text" && typeof block.text === "string"
    ? block.text
    : fallback;
}
