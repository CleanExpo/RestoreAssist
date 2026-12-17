/**
 * RA-8960: an email pulled out of a free-text contact line must be the whole
 * address. The old pattern dropped everything before a "+" (or an
 * apostrophe), so `name+tag@...` became `tag@...`: a different mailbox,
 * which then received the client's signing request.
 */
import { describe, expect, it } from "vitest";
import {
  extractEmailFromText,
  resolveClientSignatoryEmail,
} from "@/lib/contact-email";

describe("extractEmailFromText (RA-8960)", () => {
  it("reads an encoded apostrophe as part of the address, never as a break", () => {
    expect(extractEmailFromText("0400 111 222 o&#x27;brien@example.com")).toBe("o'brien@example.com");
    expect(extractEmailFromText("o&amp;#x27;brien@example.com")).toBe("o'brien@example.com");
    expect(extractEmailFromText("O&amp;#x27;Brien, pat@example.com")).toBe("pat@example.com");
    expect(extractEmailFromText(`o&${"amp;".repeat(20)}#x27;brien@example.com`)).toBeNull();
  });

  it.each([
    ["name+tag@example.com", "name+tag@example.com"],
    ["o'brien@example.com", "o'brien@example.com"],
    ["Ph 0400 000 000, email name+tag@example.com", "name+tag@example.com"],
    ["Email: o'brien@example.com.au (after 5pm)", "o'brien@example.com.au"],
    ["first.last@sub.example.co.nz", "first.last@sub.example.co.nz"],
    ["contact <a_b-c@example.com>", "a_b-c@example.com"],
    ["reach me at someone@example.com.", "someone@example.com"],
    ['"quoted@example.com"', "quoted@example.com"],
    ["write to alice@example.com!", "alice@example.com"],
    ["is it alice@example.com?", "alice@example.com"],
    ["x!#$%&*?^`{}~y@example.com", "x!#$%&*?^`{}~y@example.com"],
    ["(o'brien@example.com)", "o'brien@example.com"],
  ])("keeps the whole address in %j", (text, expected) => {
    expect(extractEmailFromText(text)).toBe(expected);
  });

  it.each([
    [null],
    [undefined],
    [""],
    ["0400 000 000"],
    ["name@"],
    ["@example.com"],
    ["name@localhost"],
  ])("returns null when %j holds no address", (text) => {
    expect(extractEmailFromText(text)).toBeNull();
  });

  it("takes the first address when there are two", () => {
    expect(extractEmailFromText("a+1@example.com or b@example.com")).toBe(
      "a+1@example.com",
    );
  });

  // A malformed address must give no address, never a valid-looking part of
  // itself: the part is someone else's mailbox.
  it.each([
    ["name@example.com.au123"],
    ["name@example.com.au-foo"],
    ["name@example.com..au"],
    ["name@-example.com"],
    ["name.@example.com"],
    ["a..b@example.com"],
    [".a@example.com"],
    ["a@b@example.com"],
    ["name@example.c"],
    ["a@example.com.-"],
    ["a@example.com-."],
    // A leading quote or backtick is legal in a local part, so "'alice@..."
    // is either that address or "alice@..." in quotes. Guessing would pick
    // one of two real mailboxes; no address is the safe answer.
    ["'alice@example.com"],
    ["`alice@example.com"],
    ["'quoted@example.com'"],
    // A character outside the address alphabet keeps the token whole and
    // invalid; it never restarts the address after it.
    ["renée@example.com"],
    ["tāne@example.co.nz"],
    // / | and = are legal in a local part but in free text usually glue an
    // address to what came before it: two possible mailboxes, so none.
    ["0400000000/john@example.com"],
    ["000|john@example.com"],
    ["email=john@example.com"],
  ])("returns null for the malformed address %j, not part of it", (text) => {
    expect(extractEmailFromText(text)).toBeNull();
  });

  // Named limit: a hyphen or digit is common inside real local parts, so a
  // token glued that way is returned whole, never split. It is not a stranger's
  // shortened mailbox; the user sees and can correct it.
  it("returns a hyphen-glued token whole rather than splitting it", () => {
    expect(extractEmailFromText("0400-john@example.com")).toBe(
      "0400-john@example.com",
    );
  });

  it("skips a malformed address and takes a later whole one", () => {
    expect(
      extractEmailFromText("old name@example.com.au123, new b+c@example.org"),
    ).toBe("b+c@example.org");
  });

  // The class behind every defect found so far: returning part of a longer
  // typed token. The oracle is independent of the helper: an edge is the
  // start or end of the text or one of the listed separators. After the
  // address only sentence punctuation that no address can end in may come
  // before that edge.
  it("never returns part of a longer typed token (seeded fuzz)", () => {
    const SEPARATORS = new Set([
      " ",
      "\t",
      "\n",
      ",",
      ";",
      ":",
      "<",
      ">",
      "(",
      ")",
      "[",
      "]",
      '"',
    ]);
    const TRAILING = new Set([".", "!", "?", "'", "`"]);
    const alphabet = "ab9'`.+-!?@@ ,<>é/=|ā";
    let seed = 8960;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const pieces = [
      "a",
      "b.co",
      "x.com",
      "example.com.au",
      "@",
      "'",
      "`",
      ".",
      "é",
      " ",
      " name+tag@example.com",
      " o'b@x.co",
    ];
    let returned = 0;
    for (let i = 0; i < 20000; i += 1) {
      let text = "";
      const len = 1 + Math.floor(next() * 12);
      for (let j = 0; j < len; j += 1) {
        text +=
          next() < 0.5
            ? pieces[Math.floor(next() * pieces.length)]
            : alphabet[Math.floor(next() * alphabet.length)];
      }
      const email = extractEmailFromText(text);
      if (email === null) continue;
      returned += 1;
      // The address may occur more than once (an invalid glued copy, then a
      // clean one); at least one occurrence must sit between clean edges.
      let clean = false;
      for (
        let at = text.indexOf(email);
        at >= 0;
        at = text.indexOf(email, at + 1)
      ) {
        const leftOk = at === 0 || SEPARATORS.has(text[at - 1]);
        let k = at + email.length;
        while (k < text.length && TRAILING.has(text[k])) k += 1;
        const rightOk = k === text.length || SEPARATORS.has(text[k]);
        if (leftOk && rightOk) clean = true;
      }
      expect(clean, `edges in ${JSON.stringify(text)}`).toBe(true);
    }
    // The fuzz must actually exercise returned addresses.
    expect(returned).toBeGreaterThan(500);
  });

  it("scans a long line with no address in linear time", () => {
    const n = 200_000;
    const text = "a".repeat(n) + "@" + "b".repeat(n);
    const started = performance.now();
    expect(extractEmailFromText(text)).toBeNull();
    // The old pattern took over 10 s at n = 100 000; a single pass takes a
    // few milliseconds. The bound leaves room for a loaded machine.
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("resolveClientSignatoryEmail (RA-8960)", () => {
  it("prefers the linked client record's email over the free-text line", () => {
    expect(
      resolveClientSignatoryEmail({
        clientEmail: "office+jobs@example.com",
        clientContactDetails: "someone-else@example.com",
      }),
    ).toBe("office+jobs@example.com");
  });

  it("trims the client record's email", () => {
    expect(
      resolveClientSignatoryEmail({
        clientEmail: "  office@example.com ",
        clientContactDetails: null,
      }),
    ).toBe("office@example.com");
  });

  it("falls back to the free-text line when there is no linked client", () => {
    expect(
      resolveClientSignatoryEmail({
        clientEmail: null,
        clientContactDetails: "0400 000 000 name+tag@example.com",
      }),
    ).toBe("name+tag@example.com");
  });

  it("falls back to the free-text line when the client record's email is not a single address", () => {
    expect(
      resolveClientSignatoryEmail({
        clientEmail: "not an email",
        clientContactDetails: "o'brien@example.com",
      }),
    ).toBe("o'brien@example.com");
  });

  it.each([
    ["name.@example.com"],
    ["a..b@example.com"],
    ["x@example.com.au123"],
  ])(
    "falls back to the free-text line when the client record's email %j is malformed",
    (clientEmail) => {
      expect(
        resolveClientSignatoryEmail({
          clientEmail,
          clientContactDetails: "right@example.org",
        }),
      ).toBe("right@example.org");
    },
  );

  it("returns null when neither source holds an address", () => {
    expect(
      resolveClientSignatoryEmail({
        clientEmail: "",
        clientContactDetails: "call 0400 000 000",
      }),
    ).toBeNull();
  });
});
