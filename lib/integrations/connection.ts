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
  /** Disconnected. Nothing may come in. */
  pending: boolean;
  /** When somebody set out to connect it, which is before it was made. */
  asked: Date | null;
  /** When it was disconnected. */
  ended: Date | null;
}

/** What `config` holds while nothing is connected, another one each time. */
export const noConnection = (now = new Date()): string =>
  JSON.stringify({ connection: { id: crypto.randomUUID(), ended: now.toISOString() } });

/** What `config` holds for a connection made now, by a sign-in begun at `asked`. */
export const newConnection = (now = new Date(), asked = now): string =>
  JSON.stringify({
    connection: { id: crypto.randomUUID(), since: now.toISOString(), asked: asked.toISOString() },
  });

/**
 * Whether a sign-in begun at `asked` may take the place of this connection. One
 * disconnected since stays so, and of two sign-ins the one begun last is meant,
 * whichever of them comes back first.
 */
export function mayReplace(config: string | null | undefined, asked: Date): boolean {
  const last = readConnection(config);
  if (last.ended) return last.ended < asked;
  const said = last.asked ?? last.since;
  return said === null || said <= asked;
}

const dateOf = (value: unknown): Date | null => {
  const date = typeof value === "string" ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date : null;
};

export function readConnection(config: string | null | undefined): Connection {
  const none = { id: null, since: null, pending: false, asked: null, ended: null };
  if (!config) return none;
  let stored: unknown;
  try {
    stored = JSON.parse(config);
  } catch {
    return none;
  }
  const made = (stored as { connection?: Record<string, unknown> } | null)?.connection;
  if (!made || typeof made !== "object" || typeof made.id !== "string") return none;
  const since = dateOf(made.since);
  return {
    id: made.id,
    since,
    pending: since === null,
    asked: dateOf(made.asked),
    ended: dateOf(made.ended),
  };
}
