/**
 * The one owner for pulling an email address out of free text (RA-8960).
 *
 * A contact line such as "Ph 0400 000 000, name+tag@example.com" is typed by
 * hand. The address taken from it may receive a signing request carrying the
 * client's name, address and claim, so it must be the whole address or
 * nothing. The earlier local patterns allowed only word characters, dots and
 * hyphens before the "@", so `name+tag@...` was cut to `tag@...` and
 * `o'brien@...` to `brien@...`: real, different mailboxes.
 */

// RFC 5322 dot-atom characters for the local part. Everything that may
// legally appear there is in the class, so a match can never begin part-way
// through an address.
const LOCAL_CHARS = "A-Za-z0-9!#$%&'*+/=?^_`{|}~.-";
const LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?";
const EMAIL_IN_TEXT = new RegExp(
  `[${LOCAL_CHARS}]+@(?:${LABEL}\\.)+[A-Za-z]{2,}(?![A-Za-z0-9-])`,
);

/**
 * The first email address in `text`, whole, or null when there is none.
 * Quotes or dots wrapped around an address ("'a@b.com'") are not part of it.
 */
export function extractEmailFromText(
  text: string | null | undefined,
): string | null {
  if (!text) return null;
  const match = EMAIL_IN_TEXT.exec(text);
  if (!match) return null;
  // A local part cannot start with a dot, and a leading quote or backtick is
  // almost always punctuation around the address rather than part of it.
  const email = match[0].replace(/^[.'`]+/, "");
  const at = email.indexOf("@");
  return at > 0 ? email : null;
}

/**
 * The address a client signing request goes to. The linked Client record is
 * the structured source and wins; the free-text contact line is only a
 * fallback for reports with no linked client (or a client record whose email
 * is not a single address).
 */
export function resolveClientSignatoryEmail(input: {
  clientEmail: string | null | undefined;
  clientContactDetails: string | null | undefined;
}): string | null {
  const structured = input.clientEmail?.trim();
  if (structured && extractEmailFromText(structured) === structured) {
    return structured;
  }
  return extractEmailFromText(input.clientContactDetails);
}
