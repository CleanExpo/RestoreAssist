/** Reading what a page asks of the import routes. */

/** A whole number from 1 up, or the usual one when it is not that. */
export function countParam(value: string | null, usual: number, most = 1_000_000): number {
  const count = value && /^\d{1,9}$/.test(value.trim()) ? Number(value) : 0;
  return count > 0 ? Math.min(count, most) : usual;
}

/** The body as an object. Empty when it is anything else, or not JSON. */
export async function readObject(request: Request): Promise<Record<string, unknown>> {
  const body: unknown = await request.json().catch(() => null);
  return body && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
}
