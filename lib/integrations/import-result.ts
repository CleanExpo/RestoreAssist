import { apiErrorMessage } from "@/lib/api-error-message";

export interface ImportProblem {
  id: string;
  error: string;
  /** Somebody already here has the same email: the client this may be. */
  match?: { clientId: string; name: string };
}

export interface ImportResult {
  imported: number;
  failed: number;
  /** How many were sent with no answer that adds up. They may be in. */
  unknown: number;
  problems: ImportProblem[];
}

function readProblem(value: unknown): ImportProblem | null {
  if (!value || typeof value !== "object") return null;
  const { id, error, match } = value as Record<string, unknown>;
  if (typeof id !== "string" || typeof error !== "string") return null;
  const { clientId, name } = (match ?? {}) as Record<string, unknown>;
  return {
    id,
    error,
    ...(typeof clientId === "string" && typeof name === "string"
      ? { match: { clientId, name } }
      : {}),
  };
}

/**
 * What an import says it did with these ids. Believed only when every part of
 * it agrees: the counts, the list of what failed, and the status.
 */
export function readImportResult(
  status: number,
  body: unknown,
  ids: string[],
): ImportResult {
  const answer = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const { imported, failed, success } = answer;
  // Refused before it looked at any record (signed out, not allowed).
  if (status >= 400 && status < 500 && imported === undefined) {
    return {
      imported: 0,
      failed: ids.length,
      unknown: 0,
      problems: [{ id: "", error: apiErrorMessage(body) || "The import was refused" }],
    };
  }
  const problems = Array.isArray(answer.errors) ? answer.errors.map(readProblem) : [];
  const count = (value: unknown): value is number =>
    Number.isSafeInteger(value) && (value as number) >= 0;
  const nothingImported = imported === 0;
  const agrees =
    count(imported) &&
    count(failed) &&
    imported + failed === ids.length &&
    problems.length === failed &&
    problems.every((problem) => problem && ids.includes(problem.id)) &&
    new Set(problems.map((problem) => problem?.id)).size === failed &&
    success === !nothingImported &&
    (nothingImported ? status === 422 : status >= 200 && status < 300);
  if (!agrees) return { imported: 0, failed: 0, unknown: ids.length, problems: [] };
  return {
    imported: imported as number,
    failed: failed as number,
    unknown: 0,
    problems: problems.flatMap((problem) => problem ?? []),
  };
}
