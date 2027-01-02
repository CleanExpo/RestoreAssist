/** One pricing of a job at a time, whichever page or route asks for it. */
import { Prisma } from "@prisma/client";

/** Holds the job until the transaction ends. Read its scope after this, not before. */
export async function lockForPricing(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  inspectionId: string,
): Promise<void> {
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Inspection" WHERE "id" = ${inspectionId} FOR UPDATE`);
}
