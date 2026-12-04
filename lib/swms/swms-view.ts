/**
 * RA-8798: what the SWMS panel shows for one job. Reads only: building this
 * view never writes a row, so opening a SWMS cannot change its text.
 */

import { prisma } from "@/lib/prisma";
import {
  assertInspectionAssignedWrite,
  type SessionLike,
} from "@/lib/auth/assert-tenancy";
import { loadActorProgressRole } from "@/lib/progress/actor-role";
import { generateSwmsDraft, type SwmsDraft } from "./auto-generator";
import {
  isSwmsOutOfDate,
  isSwmsSigned,
  parseSwmsContent,
  readSwmsRecord,
  roleMaySignSwms,
} from "./sign-swms";

export interface SwmsView {
  /** A SWMS has been saved for this job. */
  exists: boolean;
  /** Names the saved text. Sent back when signing or replacing it. */
  revision: string | null;
  /** The saved SWMS, or null when none exists or it cannot be read. */
  draft: SwmsDraft | null;
  /** A SWMS is saved but is not in the current format. */
  unreadable: boolean;
  signedAt: string | null;
  signedByName: string | null;
  /** The job's hazards have moved past the saved SWMS (isSwmsOutOfDate). */
  outOfDate: boolean;
  /** This person may create or update the SWMS. */
  canEdit: boolean;
  /** This person may sign the SWMS. */
  canSign: boolean;
}

/**
 * The caller must already have proved the session can READ this job.
 * `canEdit` and `canSign` are worked out here from the database.
 */
export async function buildSwmsView(
  session: SessionLike,
  inspectionId: string,
): Promise<SwmsView> {
  const userId = session.user?.id ?? "";
  const [record, current, write, role] = await Promise.all([
    readSwmsRecord(prisma, inspectionId),
    generateSwmsDraft(inspectionId),
    assertInspectionAssignedWrite(session, inspectionId),
    userId ? loadActorProgressRole(userId) : Promise.resolve(null),
  ]);

  const canEdit = write.ok;
  const canSign = canEdit && roleMaySignSwms(role);

  if (!record) {
    return {
      exists: false,
      revision: null,
      draft: null,
      unreadable: false,
      signedAt: null,
      signedByName: null,
      outOfDate: false,
      canEdit,
      canSign,
    };
  }

  const draft = parseSwmsContent(record.contentJson);
  const signed = isSwmsSigned(record);
  let signedByName: string | null = null;
  if (signed) {
    const signer = record.signedByUserId
      ? await prisma.user.findUnique({
          where: { id: record.signedByUserId },
          select: { name: true },
        })
      : null;
    signedByName = signer?.name?.trim() || "A team member";
  }

  return {
    exists: true,
    revision: record.revision,
    draft,
    unreadable: draft === null,
    signedAt: signed ? record.signedAt.toISOString() : null,
    signedByName,
    outOfDate: isSwmsOutOfDate(record, JSON.stringify(current)),
    canEdit,
    canSign,
  };
}
