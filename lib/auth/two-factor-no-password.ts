/**
 * RA-8813 - the one owner of "may two-factor be turned on for this account?".
 * No server imports, so the security page can show the same reason the routes
 * give.
 */

import type { Prisma } from "@prisma/client";

/**
 * RA-8813 - two-factor may only be turned on for an account that signs in with
 * a password. Google and Apple sign-in is refused once two-factor is on
 * (lib/auth.ts signIn callback), so an account with no password and two-factor
 * on has no way in. Their Google or Apple account has its own second factor.
 *
 * Same test as sign-in (`!user.password` refuses), so null and "" both count as
 * no password.
 */
export function hasPasswordOnFile(
  password: string | null | undefined,
): boolean {
  return Boolean(password);
}

/** The same rule as a database condition, for the conditional write in /enable. */
export const PASSWORD_ON_FILE_WHERE: Prisma.UserWhereInput = {
  AND: [{ password: { not: null } }, { password: { not: "" } }],
};

export const NO_PASSWORD_MESSAGE =
  "Two-factor authentication can only be turned on for an account that signs in with a password. You sign in with Google or Apple, so turn on two-step verification in your Google or Apple account instead.";
