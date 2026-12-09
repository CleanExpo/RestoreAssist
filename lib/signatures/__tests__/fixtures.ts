/**
 * Signature values for tests that call a signing route (RA-8604).
 *
 * The signing routes refuse any value the PDF cannot draw. Tests that sent
 * their own placeholder ("AA", a bare PNG header) stopped at that 400 before
 * the guard they were written for, twice. Every such test takes its values
 * from here; signing-route-fixtures.guard.test.ts refuses an inline PNG literal in
 * those files, and signature-format.test.ts proves these two values behave
 * as named.
 */

/** A complete 1x1 RGBA PNG, as the drawing pad exports. The gate accepts it. */
export const DRAWN_SIGNATURE_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** The eight-byte PNG header and nothing else. The gate refuses it. */
export const PNG_HEADER_ONLY = "data:image/png;base64,iVBORw0KGgo=";
