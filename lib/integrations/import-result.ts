import { apiErrorMessage } from "@/lib/api-error-message";

/** Who it may be, and what a yes sends back to say these two were compared. */
export interface ImportMatch {
  clientId: string;
  name: string;
  /** The customer coming in, as they were compared. */
  incoming: string;
  proof: string;
}

export interface ImportProblem {
  id: string;
  error: string;
  /** Somebody already here has the same email: the client this may be. */
  match?: ImportMatch;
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
  const { clientId, name, incoming, proof } = (match ?? {}) as Record<string, unknown>;
  return {
    id,
    error,
    ...(typeof clientId === "string" && typeof name === "string" && typeof incoming === "string" && typeof proof === "string"
      ? { match: { clientId, name, incoming, proof } }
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
  sent: string[],
): ImportResult {
  // One asked for twice is one record, and is counted as one.
  const ids = [...new Set(sent)];
  const answer = (
    body && typeof body === "object" && !Array.isArray(body) ? body : {}
  ) as Record<string, unknown>;
  const { imported, failed, success } = answer;
  // Refused before it looked at any record (signed out, not allowed). Only
  // when it says so itself: a request that ran out of time, or an answer that
  // cannot be read, may have imported some.
  const refusal =
    status >= 400 && status < 500 && status !== 408 && status !== 499
      ? apiErrorMessage(body)
      : null;
  const counted = ["imported", "failed", "errors", "success"].some((key) => key in answer);
  if (refusal && !counted) {
    return {
      imported: 0,
      failed: ids.length,
      unknown: 0,
      problems: [{ id: "", error: refusal }],
    };
  }
  const listed = answer.errors ?? [];
  // Anything else there says something this cannot read.
  const problems = Array.isArray(listed) ? listed.map(readProblem) : [null];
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
