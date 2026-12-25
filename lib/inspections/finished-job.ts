/**
 * RA-7968 - the one test for "this job is finished, so new evidence was refused".
 *
 * Client-safe. The server and every capture screen share the status, the code
 * and the wording from here. The status alone is not enough: `proxy.ts` also
 * answers 423 while "Preview as customer" is on.
 */
export const FINISHED_JOB_STATUS = 423;
export const FINISHED_JOB_CODE = "JOB_FINISHED";

export const FINISHED_JOB_KEPT_ON_DEVICE =
  "Not uploaded: this job is finished. Your capture is still saved on this device.";
export const FINISHED_JOB_KEPT_ON_SCREEN =
  "Not saved: this job is finished. Your entry is still on this screen.";
export const FINISHED_JOB_MAY_BE_ON_JOB =
  "This photo may already be on the job. Check the job's photos before retrying.";

export const READING_MAY_BE_ON_JOB =
  "This reading may already be on the job. Check the job's readings. If it is there, remove this copy. If not, retry.";
export const REMOVE_READING_COPY =
  "Remove this reading from the device? Only do this if you can see it on the job. This cannot be undone.";

/** True only for the finished-job refusal, never for another 423. */
export function isFinishedJobRefusal(status: number, body: unknown): boolean {
  if (status !== FINISHED_JOB_STATUS) return false;
  const error = (body as { error?: unknown } | null)?.error;
  return (
    (error as { code?: unknown } | null | undefined)?.code === FINISHED_JOB_CODE
  );
}

/** Same test on a Response. Reads a copy, so the caller can still read the body. */
export async function isFinishedJobResponse(response: Response): Promise<boolean> {
  if (response.status !== FINISHED_JOB_STATUS) return false;
  return isFinishedJobRefusal(
    response.status,
    await response.clone().json().catch(() => null),
  );
}
