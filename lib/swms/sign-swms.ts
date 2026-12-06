/**
 * RA-8798: the one owner of the saved SWMS (Safe Work Method Statement) for
 * a job, and of its signature.
 *
 * Everything that WRITES the SwmsDraft table lives here, and so does the one
 * answer to "is this SWMS signed". The stabilisation guard, the routes and
 * the Claims page all call this file. A guard test
 * (lib/__tests__/swms-draft-one-writer-guard.test.ts) fails when another file
 * writes the table.
 *
 * Callers save and sign through ./swms-writes.ts, which reads the hazards and
 * the signer's role inside the same transaction.
 *
 * Rules this file keeps:
 *   - A signature covers one text. Signing names the revision the person
 *     read; if the text changed since, the signing is refused.
 *   - A signed SWMS is never edited in place. A new revision replaces the
 *     text AND clears the signature in one statement, and the old signature
 *     and the exact text it covered are kept in the job's audit log.
 *   - Two requests cannot both sign: the write only matches an unsigned row.
 */

import { createHash } from "node:crypto";
import type { ClaimState, Prisma, PrismaClient } from "@prisma/client";
import {
  canPerformTransition,
  type ProgressRole,
} from "@/lib/progress/permissions";
import type { SwmsDraft, SwmsHazard } from "./auto-generator";

/** Any client that can read the table: the global one or a transaction. */
type ReadDb =
  | Pick<PrismaClient, "swmsDraft">
  | Pick<Prisma.TransactionClient, "swmsDraft">;

/** A transaction that can write the table and the job's audit log. */
type WriteDb = Pick<Prisma.TransactionClient, "swmsDraft" | "auditLog">;

export interface SwmsSignature {
  id: string;
  signedAt: Date | null;
}

export interface SwmsRecord {
  id: string;
  contentJson: string;
  /** Names this exact text. Changes whenever the text changes. */
  revision: string;
  signedAt: Date | null;
  signedByUserId: string | null;
  updatedAt: Date;
}

/** The name of one exact SWMS text. Same text, same name. */
export function swmsRevision(contentJson: string): string {
  return createHash("sha256").update(contentJson, "utf8").digest("hex");
}

/** The one answer to "is this SWMS signed". */
export function isSwmsSigned(
  row: { signedAt: Date | null } | null | undefined,
): row is { signedAt: Date } {
  return row?.signedAt instanceof Date;
}

/**
 * Who may sign: exactly the roles that may attest stabilisation, because the
 * signed SWMS is what that step asks for. A junior technician may not.
 */
export function roleMaySignSwms(role: ProgressRole | null): boolean {
  if (!role) return false;
  const attestFrom: ClaimState = "STABILISATION_ACTIVE";
  return canPerformTransition(role, attestFrom, "attest_stabilisation");
}

/** The signature state of a job's SWMS, or null when the job has none. */
export async function loadSwmsSignature(
  db: ReadDb,
  inspectionId: string,
): Promise<SwmsSignature | null> {
  return db.swmsDraft.findFirst({
    where: { inspectionId },
    select: { id: true, signedAt: true },
  });
}

/** The saved SWMS with its revision name, or null. Reads only. */
export async function readSwmsRecord(
  db: ReadDb,
  inspectionId: string,
): Promise<SwmsRecord | null> {
  const row = await db.swmsDraft.findFirst({
    where: { inspectionId },
    select: {
      id: true,
      contentJson: true,
      signedAt: true,
      signedByUserId: true,
      updatedAt: true,
    },
  });
  if (!row) return null;
  return { ...row, revision: swmsRevision(row.contentJson) };
}

const RISK_LEVELS: readonly string[] = ["HIGH", "MEDIUM", "LOW"];

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

function isHazard(value: unknown): value is SwmsHazard {
  if (!value || typeof value !== "object") return false;
  const h = value as Record<string, unknown>;
  return (
    typeof h.category === "string" &&
    typeof h.description === "string" &&
    typeof h.riskLevel === "string" &&
    RISK_LEVELS.includes(h.riskLevel) &&
    isStringList(h.controls) &&
    isStringList(h.clauseRefs)
  );
}

/**
 * The saved text as a SWMS, or null when it is not in the shape the
 * generator writes (an older or hand-made row). Never throws.
 */
export function parseSwmsContent(contentJson: string): SwmsDraft | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contentJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const d = parsed as Record<string, unknown>;
  if (
    typeof d.inspectionId !== "string" ||
    !Array.isArray(d.hazards) ||
    !d.hazards.every(isHazard) ||
    !isStringList(d.clauseRefs) ||
    !isStringList(d.stateWhsRefs) ||
    !isStringList(d.signatoriesRequired)
  ) {
    return null;
  }
  return parsed as SwmsDraft;
}

/** Every entry of `needed` appears, whole and unchanged, in `have`. */
function containsAll(have: unknown[], needed: unknown[]): boolean {
  const held = new Set(have.map((entry) => JSON.stringify(entry)));
  return needed.every((entry) => held.has(JSON.stringify(entry)));
}

/**
 * The one answer to "have the job's hazards moved past the saved SWMS".
 *
 * An unsigned SWMS is out of date on any difference: update it, read it, sign
 * it. A signed one is out of date only when the job now gives something the
 * signed text does not hold (a hazard, a changed control or clause, a law
 * reference). The generator drops the electrical and gas hazards once they are
 * made safe; that is working to the signed SWMS, not a reason to sign again.
 * Signed text that cannot be read counts as out of date.
 */
export function isSwmsOutOfDate(
  row: { contentJson: string; signedAt: Date | null },
  currentContentJson: string,
): boolean {
  if (row.contentJson === currentContentJson) return false;
  if (!isSwmsSigned(row)) return true;
  const saved = parseSwmsContent(row.contentJson);
  const current = parseSwmsContent(currentContentJson);
  if (!saved || !current) return true;
  return !(
    saved.inspectionId === current.inspectionId &&
    containsAll(saved.hazards, current.hazards) &&
    containsAll(saved.clauseRefs, current.clauseRefs) &&
    containsAll(saved.stateWhsRefs, current.stateWhsRefs) &&
    containsAll(saved.signatoriesRequired, current.signatoriesRequired)
  );
}

export type SaveSwmsOutcome =
  /** No SWMS existed; one was saved. */
  | "created"
  /** An unsigned SWMS got the new text. */
  | "updated"
  /** The saved text already matches; nothing was written. */
  | "unchanged"
  /** A signed SWMS was replaced by a new, unsigned revision. */
  | "replaced"
  /** Refused: the SWMS is signed and no new revision was asked for. */
  | "signed"
  /** Refused: the SWMS changed since the caller read it. */
  | "stale";

/**
 * Save the generated SWMS text for a job.
 *
 * An unsigned SWMS takes the new text. A signed one is left alone unless
 * `replaceSignedRevision` names the signed text the person is looking at;
 * then the text is replaced and the signature cleared in one statement.
 */
export async function saveSwmsDraft(
  tx: WriteDb,
  args: {
    inspectionId: string;
    contentJson: string;
    actorUserId: string;
    replaceSignedRevision?: string;
  },
): Promise<SaveSwmsOutcome> {
  const existing = await readSwmsRecord(tx, args.inspectionId);

  if (!existing) {
    try {
      await tx.swmsDraft.create({
        data: {
          inspectionId: args.inspectionId,
          contentJson: args.contentJson,
        },
      });
    } catch (err) {
      // Another request created it first (inspectionId is unique).
      if ((err as { code?: string } | null)?.code === "P2002") return "stale";
      throw err;
    }
    return "created";
  }

  if (existing.contentJson === args.contentJson) return "unchanged";

  if (!isSwmsSigned(existing)) {
    const written = await tx.swmsDraft.updateMany({
      where: {
        id: existing.id,
        signedAt: null,
        contentJson: existing.contentJson,
      },
      data: { contentJson: args.contentJson },
    });
    return written.count === 1 ? "updated" : "stale";
  }

  if (args.replaceSignedRevision === undefined) return "signed";
  if (args.replaceSignedRevision !== existing.revision) return "stale";

  const replaced = await tx.swmsDraft.updateMany({
    where: {
      id: existing.id,
      signedAt: existing.signedAt,
      contentJson: existing.contentJson,
    },
    data: {
      contentJson: args.contentJson,
      signedAt: null,
      signedByUserId: null,
    },
  });
  if (replaced.count !== 1) return "stale";

  // The old signature is history, not a live signature: keep it on the job.
  await tx.auditLog.create({
    data: {
      inspectionId: args.inspectionId,
      action: "SWMS signed revision replaced",
      entityType: "SwmsDraft",
      entityId: existing.id,
      userId: args.actorUserId,
      previousValue: JSON.stringify({
        revision: existing.revision,
        signedAt: existing.signedAt.toISOString(),
        signedByUserId: existing.signedByUserId,
        contentJson: existing.contentJson,
      }),
      newValue: JSON.stringify({
        revision: swmsRevision(args.contentJson),
        signedAt: null,
      }),
    },
  });
  return "replaced";
}

export type SignSwmsOutcome =
  /** This request signed it. */
  | "signed"
  /** It was already signed; nothing was written. */
  | "already_signed"
  /** Refused: the job has no SWMS. */
  | "missing"
  /** Refused: the text is not the one the person read. */
  | "stale"
  /** Refused: the job's hazards no longer give this text. Update it first. */
  | "out_of_date";

/**
 * Record one signature on the SWMS text named by `revision`.
 *
 * The write matches only a row that is still unsigned and still holds that
 * text, so a second tap, a second person, or a text change in between cannot
 * produce a second signature or a signature on unread text.
 */
export async function signSwms(
  tx: WriteDb,
  args: {
    inspectionId: string;
    userId: string;
    revision: string;
    /** The SWMS the job's hazards give right now, as saved text. */
    currentContentJson: string;
    now?: Date;
  },
): Promise<SignSwmsOutcome> {
  const existing = await readSwmsRecord(tx, args.inspectionId);
  if (!existing) return "missing";
  if (isSwmsSigned(existing)) return "already_signed";
  if (existing.revision !== args.revision) return "stale";
  // A signature must not land on a SWMS the job has moved on from.
  if (isSwmsOutOfDate(existing, args.currentContentJson)) return "out_of_date";

  const written = await tx.swmsDraft.updateMany({
    where: {
      id: existing.id,
      signedAt: null,
      contentJson: existing.contentJson,
    },
    data: {
      signedAt: args.now ?? new Date(),
      signedByUserId: args.userId,
    },
  });
  if (written.count === 1) return "signed";

  const after = await loadSwmsSignature(tx, args.inspectionId);
  return isSwmsSigned(after) ? "already_signed" : "stale";
}
