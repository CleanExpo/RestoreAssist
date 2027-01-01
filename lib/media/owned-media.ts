import { prisma } from "@/lib/prisma";

/**
 * RA-8350: the stored path of a media asset the user may open, or null.
 *
 * `path` comes from the request, so it is only ever a lookup key. Callers must
 * build the delivery URL from the returned value, never from `path`. A file
 * that does not exist and a file that belongs to another business both give
 * null, so a caller cannot tell which it was.
 */
export async function findOwnedStoragePath(
  userId: string,
  path: string,
): Promise<string | null> {
  const asset = await prisma.mediaAsset.findFirst({
    where: {
      storagePath: path,
      workspace: { members: { some: { userId, status: "ACTIVE" } } },
    },
    select: { storagePath: true },
  });
  return asset?.storagePath ?? null;
}
