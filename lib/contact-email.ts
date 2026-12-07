/**
 * The one owner for pulling an email address out of free text (RA-8960).
 *
 * A contact line such as "Ph 0400 000 000, name+tag@example.com" is typed by
 * hand. The address taken from it may receive a signing request carrying the
 * client's name, address and claim, or decide which client record a report
 * links to, so it must be the whole address or nothing. The earlier local
 * patterns each listed their own local-part characters and left some out, so
 * `name+tag@...` was cut to `tag@...` and `o'brien@...` to `brien@...`: real,
 * different mailboxes.
 *
 * Design: one linear pass splits the text into maximal runs of characters an
 * address can hold, then each run is validated whole. A run that is not a
 * valid address is skipped, never trimmed to a valid-looking part of itself
 * (`name@example.com.au123` gives nothing, not `name@example.com`). No
 * pattern here can backtrack, so a long line costs linear time.
 */

// RFC 5322 atext: every character a dot-atom local part may hold besides ".".
const ATEXT = "A-Za-z0-9!#$%&'*+/=?^_`{|}~-";
// A maximal run of characters that can appear in an address. A single
// character class with "+" under the global flag scans each character once.
const CANDIDATE_RUN = new RegExp(`[.@${ATEXT}]+`, "g");
const ATEXT_RUN = new RegExp(`^[${ATEXT}]+$`);
const LABEL_CHARS = /^[A-Za-z0-9-]+$/;
const ALNUM = /^[A-Za-z0-9]$/;
const TLD = /^[A-Za-z]{2,63}$/;

const MAX_LOCAL = 64;
const MAX_ADDRESS = 254;
const MAX_LABEL = 63;

/** True when `local` is a dot-atom: atext runs joined by single dots. */
function isDotAtom(local: string): boolean {
  if (local.length === 0 || local.length > MAX_LOCAL) return false;
  return local.split(".").every((part) => ATEXT_RUN.test(part));
}

/** True when `domain` is two or more hostname labels ending in a letter TLD. */
function isDomain(domain: string): boolean {
  const labels = domain.split(".");
  if (labels.length < 2) return false;
  const ok = labels.every(
    (label) =>
      label.length > 0 &&
      label.length <= MAX_LABEL &&
      LABEL_CHARS.test(label) &&
      ALNUM.test(label[0]) &&
      ALNUM.test(label[label.length - 1]),
  );
  return ok && TLD.test(labels[labels.length - 1]);
}

/** True when `value` is exactly one whole address and nothing else. */
export function isWholeEmail(value: string): boolean {
  if (value.length > MAX_ADDRESS) return false;
  const at = value.indexOf("@");
  if (at <= 0 || at !== value.lastIndexOf("@")) return false;
  return isDotAtom(value.slice(0, at)) && isDomain(value.slice(at + 1));
}

/**
 * Removes punctuation written around an address, not part of it: quotes or
 * backticks before it, and anything after its last letter or digit (a
 * sentence's full stop, a quote, "!"). A domain always ends in a letter.
 */
function stripSurrounding(run: string): string {
  let start = 0;
  while (start < run.length && (run[start] === "'" || run[start] === "`")) {
    start += 1;
  }
  let end = run.length;
  while (end > start && !ALNUM.test(run[end - 1])) end -= 1;
  return run.slice(start, end);
}

/**
 * The first whole email address in `text`, or null when there is none.
 * A malformed address is skipped, never shortened into a different one.
 */
export function extractEmailFromText(
  text: string | null | undefined,
): string | null {
  if (!text) return null;
  for (const match of text.matchAll(CANDIDATE_RUN)) {
    if (!match[0].includes("@")) continue;
    const candidate = stripSurrounding(match[0]);
    if (isWholeEmail(candidate)) return candidate;
  }
  return null;
}

/**
 * The address a client signing request goes to. The linked Client record is
 * the structured source and wins; the free-text contact line is only a
 * fallback for reports with no linked client, or a client record whose email
 * is not one whole address.
 */
export function resolveClientSignatoryEmail(input: {
  clientEmail: string | null | undefined;
  clientContactDetails: string | null | undefined;
}): string | null {
  const structured = input.clientEmail?.trim();
  if (structured && isWholeEmail(structured)) return structured;
  return extractEmailFromText(input.clientContactDetails);
}
