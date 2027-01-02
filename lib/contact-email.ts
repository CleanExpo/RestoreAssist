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
 * Design: one linear pass splits the text on an explicit list of separators
 * (whitespace and , ; : < > ( ) [ ] "), then each token is validated whole.
 * A token that is not one valid address is skipped, never trimmed or
 * rescanned from the middle, so the result can never be part of something
 * longer that was typed (`name@example.com.au123` and `renée@example.com`
 * give nothing, not `name@example.com` or `e@example.com`). No pattern here
 * can backtrack, so a long line costs linear time.
 */

import { decodeAllSanitizedEntities } from "@/lib/sanitize";
import { lowerPlainEmail } from "@/lib/validation/email";

// RFC 5322 atext: every character a dot-atom local part may hold besides ".".
const ATEXT = "A-Za-z0-9!#$%&'*+/=?^_`{|}~-";
// A token: a maximal run of characters that are not separators. A single
// negated class with "+" under the global flag scans each character once.
// Anything not listed here, including any non-ASCII letter, stays inside the
// token, so a token holding it fails validation instead of being split.
const TOKEN = /[^\s,;:<>()[\]"]+/g;
const ATEXT_RUN = new RegExp(`^[${ATEXT}]+$`);
const LABEL_CHARS = /^[A-Za-z0-9-]+$/;
const ALNUM = /^[A-Za-z0-9]$/;
const TLD = /^[A-Za-z]{2,63}$/;

const OTHER_CODE_IN_EMAIL = /&(?:#x?[0-9a-f]{1,8}|[a-z]{2,10});[^\s,;:<>()[\]"@]*@/i;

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

// Sentence punctuation that may follow an address inside one token. None of
// these can end an address (a domain ends in a letter), so dropping them
// from the right never changes which mailbox the address names.
const TRAILING_PUNCTUATION = new Set([".", "!", "?", "'", "`"]);

// Legal local-part characters that, in free text, more often glue an address
// to something before it ("0400 000 000/john@...", "email=john@..."). A token
// holding one is ambiguous between two mailboxes, so it gives no address.
const AMBIGUOUS_IN_TEXT = /[/|=]/;

/**
 * The first whole email address in `text`, or null when there is none.
 *
 * The result always starts at the start of a token: nothing is removed from
 * the left. From the right only TRAILING_PUNCTUATION is dropped. A token
 * that is then not one whole address is skipped, never shortened into a
 * different one. Ambiguous tokens give no address rather than a guess: one
 * that begins with a quote or backtick ("'alice@..." is a legal address and
 * also "alice@..." in quotes), or one whose local part holds / | or =.
 */
export function extractEmailFromText(
  text: string | null | undefined,
): string | null {
  return emailTokens(text).find((email) => email !== null) ?? null;
}

/**
 * The address in `text` when it names exactly one, however often. Null when it
 * names two, or holds an "@" word that can't be read as a whole address.
 */
export function onlyEmailInText(text: string | null | undefined): string | null {
  const [first, ...rest] = emailTokens(text);
  if (!first) return null;
  const same = rest.every((email) => email !== null && lowerPlainEmail(email) === lowerPlainEmail(first));
  return same ? first : null;
}

/** Each word holding an "@", as its whole address or null. */
function emailTokens(text: string | null | undefined): Array<string | null> {
  if (!text) return [];
  // Read "o&#x27;brien@" as o'brien@, never as brien@.
  const plain = decodeAllSanitizedEntities(text);
  if (plain === null) return [];
  // Any other code before an "@" would be cut at its ";", leaving someone
  // else's address, so nothing here can be trusted.
  if (OTHER_CODE_IN_EMAIL.test(plain)) return [];
  return (plain.match(TOKEN) ?? []).filter((token) => token.includes("@")).map(readEmailToken);
}

function readEmailToken(token: string): string | null {
  if (token[0] === "'" || token[0] === "`") return null;
  let end = token.length;
  while (end > 0 && TRAILING_PUNCTUATION.has(token[end - 1])) end -= 1;
  const candidate = token.slice(0, end);
  if (!isWholeEmail(candidate)) return null;
  return AMBIGUOUS_IN_TEXT.test(candidate.slice(0, candidate.indexOf("@"))) ? null : candidate;
}

/**
 * The first phone number in `text`, as typed, or null. Australian and New
 * Zealand numbers only, so digits in an email address, a business number or a
 * claim number are not saved as somebody's phone.
 */
export function phoneInText(text: string | null | undefined): string | null {
  const rest = (text ?? "")
    .replace(/\S*@\S*/g, " , ")
    .replace(/\b(abn|acn|nzbn)\b[:\s]*[\d ]+/gi, " , ");
  // Not part of a longer code: "CLM-0400123456" is a claim number.
  for (const [found] of rest.matchAll(/(?<![\w-])(?:\+|\(\+?)?\d[\d ()-]{4,20}\d(?![\w-])/g)) {
    const digits = found.replace(/\D/g, "");
    if (/^(0[2-9]\d{7,9}|61[2-9]\d{8}|64[2-9]\d{7,9}|1[38]00\d{6}|13\d{4})$/.test(digits)) return found.trim();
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
  // Two addresses give none: a signing request must not go to a guess.
  return onlyEmailInText(input.clientContactDetails);
}
