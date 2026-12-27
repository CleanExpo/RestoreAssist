/**
 * The answers kept on an interview, by question id. Anything else found in the
 * column is not a set of answers, and reads as none.
 */
export function savedAnswers(
  stored: string | null | undefined,
): Record<string, unknown> {
  if (!stored) return {};
  try {
    const parsed: unknown = JSON.parse(stored);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { ...parsed }
      : {};
  } catch {
    return {};
  }
}
