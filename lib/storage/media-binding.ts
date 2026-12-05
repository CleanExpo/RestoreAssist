/**
 * Which job a stored media object belongs to (RA-8929).
 *
 * The media signer uses the service role, so it can sign any object in a
 * private bucket. A signed link may only be issued for an object that belongs
 * to the record the caller has already been allowed to read. That record is
 * the inspection (job): every genuine upload path puts the inspection id in
 * the object path, so the path itself is the binding.
 *
 * This module is the one owner of that rule. The signer
 * (`signStoredMediaUrl`) and the report and export photo fetch
 * (`resolvePhotoSource`) both call it; neither keeps its own copy.
 */

import type { StorageRef } from "@/lib/storage/sign-stored-url";

/** The record a stored media object must belong to before it is signed. */
export interface MediaOwner {
  /** The inspection (job) the caller is reading. */
  inspectionId: string;
  /**
   * First path folders genuine evidence uploads write for this inspection
   * ({@link photoOwnerFolders}). Not needed for `sketch-media`, whose paths
   * start `inspections/<inspection>/`.
   */
  ownerFolders: readonly string[];
}

/**
 * The first folder genuine uploads write for an inspection's evidence: the
 * uploader's organisation (`no-org` when they have none) from the inspection
 * routes, and the inspection's workspace or owner from the client portal.
 */
export function photoOwnerFolders(inspection: {
  userId: string;
  workspaceId: string | null;
  user: { organizationId: string | null } | null;
}): string[] {
  const folders = [
    inspection.user?.organizationId,
    inspection.workspaceId,
    inspection.userId,
    "no-org",
  ];
  return [...new Set(folders.filter((f): f is string => Boolean(f)))];
}

/**
 * Whether a parsed storage object sits under the owning inspection's own
 * folder: `<owner folder>/<inspection>/…` in the evidence buckets, as the
 * upload paths build them, or `inspections/<inspection>/…` in sketch-media.
 * The path must be clean (no empty, `.`, `..` or still-encoded segments), so
 * a path whose dot segments collapse onto another job's folder is refused.
 * Archives (`closures/<org>/<job>/…`, `handovers/<org>/<job>/…`) never match:
 * their first folder is not an owner folder and their second is not the job,
 * so they are signed only by the routes that own them.
 */
export function storageRefBelongsTo(
  ref: StorageRef,
  owner: MediaOwner,
): boolean {
  if (!owner.inspectionId) return false;
  const segments = ref.path.split("/");
  const unclean = (s: string) =>
    s === "" || s === "." || s === ".." || s.includes("%") || s.includes("\\");
  if (segments.length < 3 || segments.some(unclean)) return false;
  if (ref.bucket === "sketch-media") {
    return segments[0] === "inspections" && segments[1] === owner.inspectionId;
  }
  return (
    owner.ownerFolders.includes(segments[0]) &&
    segments[1] === owner.inspectionId
  );
}
