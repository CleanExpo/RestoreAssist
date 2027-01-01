/** Reading what a page asks of the import routes. */

/** A whole number from 1 up, or the usual one when it is not that. */
export function countParam(value: string | null, usual: number, most = 1_000_000): number {
  const count = value && /^\d{1,9}$/.test(value.trim()) ? Number(value) : 0;
  return count > 0 ? Math.min(count, most) : usual;
}

/** The database cannot hold a zero byte, and fails on one. */
const isId = (id: unknown): id is string =>
  typeof id === "string" && id !== "" && id.length <= 500 && !id.includes("\0");

/** The records asked for, each once. The text says what is wrong with them. */
export function readIds(value: unknown, field: string): string[] | { problem: string } {
  if (!Array.isArray(value) || value.length === 0) return { problem: `${field} array is required` };
  if (value.length > 100) return { problem: `${field} is limited to 100 entries per request` };
  if (!value.every(isId)) return { problem: `Each ${field} entry must be text` };
  return [...new Set(value)];
}

/** Text to look for, without what the database cannot hold. */
export const searchParam = (value: string | null) => (value ?? "").replaceAll("\0", "").trim();

/** The body as an object. Empty when it is anything else, or not JSON. */
export async function readObject(request: Request): Promise<Record<string, unknown>> {
  const body: unknown = await request.json().catch(() => null);
  return body && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
}

/** The same, where nothing sent means the usual. null when what was sent is not an object. */
export async function readObjectOrNothing(
  request: Request,
): Promise<Record<string, unknown> | null> {
  const text = await request.text();
  if (!text.trim()) return {};
  try {
    const body: unknown = JSON.parse(text);
    if (body === null) return {};
    return typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * The row each one was ticked on, as { externalId: row id }. Record numbers are
 * only unique within a company, and the connection may be for another one since.
 */
export function readRows(value: unknown): Map<string, string> {
  return new Map(
    Object.entries(value && typeof value === "object" ? value : {}).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

/** Of the rows found, those that were ticked, and what to say of the others. */
export function asTicked<T extends { id: string; externalId: string }>(
  found: T[],
  rows: Map<string, string>,
): { ticked: T[]; errors: Array<{ id: string; error: string }> } {
  const isTicked = (row: T) => rows.get(row.externalId) === row.id;
  return {
    ticked: found.filter(isTicked),
    errors: found
      .filter((row) => !isTicked(row))
      .map(({ externalId }) => ({
        id: externalId,
        error: "This list is out of date. Load the page again, then choose what to import",
      })),
  };
}
