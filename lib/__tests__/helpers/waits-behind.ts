/**
 * For tests that force an order between two real transactions: resolves
 * "waiting" once some connection is queued behind the transaction `holder`,
 * or "finished" if the work completes without queueing. Only waits caused by
 * that one transaction count, so nothing else on the database can satisfy it.
 */
import { prisma } from "@/lib/prisma";
import type { Prisma } from "@prisma/client";

export async function waitsBehind(
  holder: Prisma.TransactionClient,
  work: Promise<unknown>,
): Promise<"waiting" | "finished"> {
  let finished = false;
  const done = () => {
    finished = true;
  };
  work.then(done, done);
  const [{ pid }] = await holder.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
  for (let i = 0; i < 200; i += 1) {
    if (finished) return "finished";
    const [{ n }] = await prisma.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
    if (n > 0) return "waiting";
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("neither waited nor finished");
}
