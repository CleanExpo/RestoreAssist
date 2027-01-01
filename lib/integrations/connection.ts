/**
 * Which time a connection was made, kept in `Integration.config`. Connecting
 * again is another connection, even to a provider that does not say which
 * business it is for. One made before this was noted has no id, and is taken as
 * it is until it is next connected or disconnected.
 */
export interface Connection {
  id: string | null;
  /** What was read before this is from an earlier connection. */
  since: Date | null;
  /** Being connected, not finished, or disconnected. Nothing may come in. */
  pending: boolean;
}

/** What `config` holds from when connecting begins until it is finished. */
export const beginConnection = (): string =>
  JSON.stringify({ connection: { id: crypto.randomUUID() } });

/** The same connection, finished now. */
export const finishConnection = (config: string, now = new Date()): string =>
  JSON.stringify({ connection: { id: readConnection(config).id, since: now.toISOString() } });

export function readConnection(config: string | null | undefined): Connection {
  const none = { id: null, since: null, pending: false };
  if (!config) return none;
  let stored: unknown;
  try {
    stored = JSON.parse(config);
  } catch {
    return none;
  }
  const made = (stored as { connection?: { id?: unknown; since?: unknown } } | null)?.connection;
  if (!made || typeof made !== "object" || typeof made.id !== "string") return none;
  const since = typeof made.since === "string" ? new Date(made.since) : null;
  const known = since !== null && !Number.isNaN(since.getTime());
  return { id: made.id, since: known ? since : null, pending: !known };
}
