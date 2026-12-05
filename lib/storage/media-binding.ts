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
  /**
   * The inspection (job) the caller is reading. Empty when the job could not
   * be read back: nothing is then signed, in any bucket.
   */
  inspectionId: string;
}

/**
 * Whether a parsed storage object belongs to the owning inspection. Every
 * writer to the private buckets puts the job it writes for second in the path:
 * `<uploader folder>/<inspection>/…` in the evidence buckets and
 * `inspections/<inspection>/…` in sketch-media. The first evidence folder is
 * the uploader's organisation at upload time (or `no-org`, or the portal
 * workspace), which the job row does not record, so it is not compared: the
 * job segment is the binding.
 *
 * The path must be clean (no empty, `.`, `..` or still-encoded segments) and
 * at least three segments long, so a path whose dot segments collapse onto
 * another job's folder is refused. Job ids are server generated (cuid), so
 * an object under this job's id was written for this job. Archives
 * (`closures/<org>/<job>/…`, `handovers/<org>/<job>/…`) are refused by their
 * first folder, so they are signed only by the routes that own them.
 */
/** First folders of the server-built job archives (close and handover). */
const ARCHIVE_FOLDERS: readonly string[] = ["closures", "handovers"];

export function storageRefBelongsTo(
  ref: StorageRef,
  owner: MediaOwner,
): boolean {
  if (!owner.inspectionId) return false;
  const segments = ref.path.split("/");
  const unclean = (s: string) =>
    s === "" || s === "." || s === ".." || s.includes("%") || s.includes("\\");
  if (segments.length < 3 || segments.some(unclean)) return false;
  if (ref.bucket === "sketch-media" && segments[0] !== "inspections") {
    return false;
  }
  // Archives are signed only by their owning route, whatever ids they hold.
  if (ARCHIVE_FOLDERS.includes(segments[0])) return false;
  return segments[1] === owner.inspectionId;
}
