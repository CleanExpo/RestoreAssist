/**
 * RA-8798: the one way a job's SWMS is saved or signed.
 *
 * Two rules hold for every write, because they are kept here and nowhere else:
 *
 *   1. A write decides on what is true while it holds the job. The hazards
 *      that make the SWMS text, and the signer's role, are read inside the
 *      transaction, after the job row is claimed. Callers pass who and which
 *      text, never the text or the role themselves.
 *   2. A request that writes no SWMS leaves the job untouched. Claiming the
 *      job changes its row, so a refusal or a repeat rolls the whole
 *      transaction back.
 *
 * The table itself is written only by ./sign-swms.ts.
 */

import type { Prisma } from "@prisma/client";
import { writeWithinInspectionScope } from "@/lib/auth/assert-tenancy";
import { loadActorProgressRole } from "@/lib/progress/actor-role";
import { generateSwmsDraft } from "./auto-generator";
import {
  roleMaySignSwms,
  saveSwmsDraft,
  signSwms,
  type SaveSwmsOutcome,
  type SignSwmsOutcome,
} from "./sign-swms";

type Tx = Prisma.TransactionClient;

export type SignJobSwmsOutcome =
  | SignSwmsOutcome
  /** Refused: the signer's current role may not sign. */
  | "role_refused";

interface SaveArgs {
  inspectionId: string;
  actorUserId: string;
  replaceSignedRevision?: string;
}

interface SignArgs {
  inspectionId: string;
  userId: string;
  /** Names the text the person read. */
  revision: string;
  now?: Date;
}

/** The SWMS the job's hazards give right now, as saved text. */
async function jobSwmsText(tx: Tx, inspectionId: string): Promise<string> {
  return JSON.stringify(await generateSwmsDraft(inspectionId, tx));
}

/** Save the job's SWMS inside a transaction the caller already holds. */
export async function saveSwmsFromJob(
  tx: Tx,
  args: SaveArgs,
): Promise<SaveSwmsOutcome> {
  return saveSwmsDraft(tx, {
    ...args,
    contentJson: await jobSwmsText(tx, args.inspectionId),
  });
}

/**
 * Sign the job's SWMS inside a transaction the caller already holds. The
 * signer's row is locked first, so a role change waits until this commits.
 */
export async function signSwmsFromJob(
  tx: Tx,
  args: SignArgs,
): Promise<SignJobSwmsOutcome> {
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${args.userId} FOR SHARE`;
  // The role comes from the database, never from the login cookie.
  if (!roleMaySignSwms(await loadActorProgressRole(args.userId, tx))) {
    return "role_refused";
  }
  return signSwms(tx, {
    ...args,
    currentContentJson: await jobSwmsText(tx, args.inspectionId),
  });
}

/** Thrown to roll a transaction back when it wrote no SWMS. */
class NothingWritten<T> extends Error {
  constructor(readonly outcome: T) {
    super("No SWMS was written");
  }
}

/** Null when the caller's reach no longer matches the job. */
async function writeOrLeaveUntouched<T extends string>(
  scopeWhere: Prisma.InspectionWhereInput,
  wrote: readonly T[],
  work: (tx: Tx) => Promise<T>,
): Promise<T | null> {
  try {
    return await writeWithinInspectionScope(
      scopeWhere,
      { updatedAt: new Date() },
      async (tx) => {
        const outcome = await work(tx);
        if (!wrote.includes(outcome)) throw new NothingWritten(outcome);
        return outcome;
      },
    );
  } catch (err) {
    if (err instanceof NothingWritten) return err.outcome as T;
    throw err;
  }
}

/**
 * D-028: the reach is checked again inside the write, so a reassignment
 * between the route's check and the write changes nothing.
 */
export function saveJobSwms(
  scopeWhere: Prisma.InspectionWhereInput,
  args: SaveArgs,
): Promise<SaveSwmsOutcome | null> {
  return writeOrLeaveUntouched<SaveSwmsOutcome>(
    scopeWhere,
    ["created", "updated", "replaced"],
    (tx) => saveSwmsFromJob(tx, args),
  );
}

export function signJobSwms(
  scopeWhere: Prisma.InspectionWhereInput,
  args: SignArgs,
): Promise<SignJobSwmsOutcome | null> {
  return writeOrLeaveUntouched<SignJobSwmsOutcome>(scopeWhere, ["signed"], (tx) =>
    signSwmsFromJob(tx, args),
  );
}
