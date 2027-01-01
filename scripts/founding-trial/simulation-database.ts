import type { PrismaClient } from "@prisma/client";

/**
 * The simulation runs the real programme over every business it finds, so it
 * takes a database of its own: on this machine, named for it, and empty. It
 * deletes nothing, before or after. Make a new database for the next run.
 */
export function assertSimulationUrl(url: string | undefined): void {
  const refuse = (why: string): never => {
    throw new Error(`Simulation refused: ${why}. Give it a new, empty local database with "sim" in its name.`);
  };
  let parsed: URL;
  try {
    parsed = new URL(url ?? "");
  } catch {
    return refuse("DATABASE_URL is not set to a database address");
  }
  if (!["localhost", "127.0.0.1"].includes(parsed.hostname)) refuse("the database is not on this machine");
  // Settings such as ?host= send the connection somewhere else entirely.
  const extra = [...parsed.searchParams.keys()].filter((k) => k !== "schema" && k !== "connection_limit");
  if (extra.length) refuse(`the database address has the setting ${extra.join(", ")}`);
  if (!/(^|[_-])sim([_-]?\d*)?$/.test(parsed.pathname.slice(1))) refuse("the database is not named for a simulation");
}

export async function assertEmpty(db: PrismaClient): Promise<void> {
  const counts = await Promise.all([
    db.user.count(),
    db.organization.count(),
    db.foundingTrialEnrolment.count(),
    db.feedback.count(),
    db.outboundEmailDelivery.count(),
  ]);
  if (counts.some((n) => n > 0)) throw new Error("Simulation refused: the database already holds records");
}

/** A whole number of at least `min`, or a refusal. */
export function wholeNumber(value: string | undefined, fallback: number, min: number): number {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(n) || n < min) throw new Error(`Simulation refused: "${value}" is not a whole number of ${min} or more`);
  return n;
}
