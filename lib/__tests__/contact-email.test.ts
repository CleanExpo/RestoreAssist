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
  it.each([
    ["name+tag@example.com", "name+tag@example.com"],
    ["o'brien@example.com", "o'brien@example.com"],
    ["Ph 0400 000 000, email name+tag@example.com", "name+tag@example.com"],
    ["Email: o'brien@example.com.au (after 5pm)", "o'brien@example.com.au"],
    ["first.last@sub.example.co.nz", "first.last@sub.example.co.nz"],
    ["contact <a_b-c@example.com>", "a_b-c@example.com"],
    ["reach me at someone@example.com.", "someone@example.com"],
    ["'quoted@example.com'", "quoted@example.com"],
    ["x!#$%&*/=?^`{|}~y@example.com", "x!#$%&*/=?^`{|}~y@example.com"],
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
  ])("returns null for the malformed address %j, not part of it", (text) => {
    expect(extractEmailFromText(text)).toBeNull();
  });

  it("skips a malformed address and takes a later whole one", () => {
    expect(
      extractEmailFromText("old name@example.com.au123, new b+c@example.org"),
    ).toBe("b+c@example.org");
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
