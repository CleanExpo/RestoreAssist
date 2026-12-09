/**
 * RA-8886 / RA-8887 — the one reader for an optional record id that arrives in
 * a request body.
 *
 * Routes used to test a body id with plain truthiness (`if (reportId && ...)`),
 * so `0`, `false` or an object skipped the owner check and was then stored as
 * "no link". Every route that takes an optional body id reads it through this
 * function instead, so a malformed value is refused before any check or write.
 *
 *   undefined          -> { ok: true, id: undefined }  field not sent, leave as is
 *   null or "" (blank) -> { ok: true, id: null }       explicit clear
 *   non-empty string   -> { ok: true, id: <trimmed> }  run the owner check on it
 *   anything else      -> { ok: false, message }       answer 400
 */
export type OptionalBodyId =
  | { ok: true; id: string | null | undefined }
  | { ok: false; message: string };

export function readOptionalBodyId(
  value: unknown,
  field: string,
): OptionalBodyId {
  if (value === undefined) return { ok: true, id: undefined };
  if (value === null) return { ok: true, id: null };
  if (typeof value !== "string") {
    return { ok: false, message: `${field} must be a string id` };
  }
  const id = value.trim();
  return { ok: true, id: id === "" ? null : id };
}
