/**
 * Load the {@link MediaOwner} for an inspection the caller may already read
 * (RA-8929). Call it only after the route's tenancy check has passed: it
 * confirms the job still exists, not whether the caller may see it.
 */

import { prisma } from "@/lib/prisma";
import type { MediaOwner } from "@/lib/storage/media-binding";

export async function loadMediaOwner(inspectionId: string): Promise<MediaOwner> {
  const inspection = await prisma.inspection.findUnique({
    where: { id: inspectionId },
    select: { id: true },
  });
  // A job that cannot be read back owns nothing: an empty owner signs no
  // object in any bucket, sketch-media included.
  return { inspectionId: inspection ? inspection.id : "" };
}
