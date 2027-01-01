import { z } from "zod";

/**
 * The whole of what a client's own copy tells RestoreAssist (owner's rule:
 * version and health only). The copy builds this shape and the receiver refuses
 * any other, so a new field cannot be added on one side alone. If it changes,
 * change "What your copy tells RestoreAssist" in docs/operations/self-host-install.md.
 */
export const beaconReportSchema = z.strictObject({
  /** Says which licence the copy belongs to. Never stored or logged. */
  licence: z.string().min(1),
  /** A release id, so free text is refused. */
  version: z.string().regex(/^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/),
  healthy: z.boolean(),
});

export type BeaconReport = z.infer<typeof beaconReportSchema>;

/** More than any signed licence needs. */
export const BEACON_MAX_BYTES = 16 * 1024;

export const BEACON_PATH = "/api/self-host/beacon";
