/**
 * RA-8962: the one owner of the invitation password length rule.
 * Client-safe (no server imports): the sign-up page shows the number before
 * the user types, and both invite routes enforce it. Change it here only.
 */
export const INVITE_PASSWORD_MIN_LENGTH = 12;

export const INVITE_PASSWORD_TOO_SHORT_MESSAGE = `Password must be at least ${INVITE_PASSWORD_MIN_LENGTH} characters`;

/** Name of the form box a refusal belongs to (`error.fields` key). */
export type InviteField = "name" | "phone" | "password" | "headshot";

export const INVITE_FIELDS: readonly InviteField[] = [
  "name",
  "phone",
  "password",
  "headshot",
];
