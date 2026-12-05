/**
 * Load the {@link MediaOwner} for an inspection the caller may already read
 * (RA-8929). Call it only after the route's tenancy check has passed: it
 * answers which folders belong to the job, not whether the caller may see it.
 */

import { prisma } from "@/lib/prisma";
import {
  photoOwnerFolders,
  type MediaOwner,
} from "@/lib/storage/media-binding";

export async function loadMediaOwner(inspectionId: string): Promise<MediaOwner> {
  const inspection = await prisma.inspection.findUnique({
    where: { id: inspectionId },
    select: {
      userId: true,
      workspaceId: true,
      user: { select: { organizationId: true } },
    },
  });
  // A job that cannot be read back owns no evidence folder; its sketch-media
  // objects (`inspections/<id>/…`) are still bound by the id alone.
  return {
    inspectionId,
    ownerFolders: inspection ? photoOwnerFolders(inspection) : [],
  };
}
