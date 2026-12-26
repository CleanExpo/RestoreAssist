/**
 * Pilot work waits for its workspace, and an AI request can hold that for two
 * minutes. Each waiting transaction keeps a database connection, and the whole
 * app shares five, so pilot transactions take turns before they ask for one.
 */
import { prisma } from "@/lib/prisma";

const MAX_AT_ONCE = 2;
let running = 0;
const waiting: (() => void)[] = [];

/** Runs `work` in its turn. `work` must not ask for another turn. */
async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (running < MAX_AT_ONCE) running += 1;
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    return await work();
  } finally {
    // The next in line takes over this turn, so `running` stays the same.
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }
}

const transaction = (...args: unknown[]) =>
  inTurn(() => (prisma.$transaction as (...args: unknown[]) => Promise<unknown>)(...args));

/** The database client for pilot code: its transactions take turns. */
export const pilotPrisma = new Proxy({} as typeof prisma, {
  get: (_target, key) => (key === "$transaction" ? transaction : Reflect.get(prisma, key)),
});

/** Whether the database refused a transaction because another ran at the same
 * time. Nothing of it was saved, so it can be repeated. */
export function isClash(error: unknown): boolean {
  const { code, meta } = (error ?? {}) as { code?: unknown; meta?: unknown };
  // A raw query reports the database's own code.
  return code === "P2034" || (code === "P2010" && /\b(40001|40P01)\b/.test(JSON.stringify(meta) + String(error)));
}

/** Run a transaction again when it clashed, unless `mayRepeat` says otherwise. */
export async function retryClash<T>(work: () => Promise<T>, mayRepeat: () => boolean = () => true): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= 10 || !isClash(error) || !mayRepeat()) throw error;
      // Different waits, so that the same two do not keep clashing.
      await new Promise((done) => setTimeout(done, Math.random() * 50 * attempt));
    }
  }
}
