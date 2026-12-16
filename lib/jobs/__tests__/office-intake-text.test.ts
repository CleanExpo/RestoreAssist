/**
 * RA-8515 — office intake text is stored as typed. Escaping happens where it
 * is rendered, never before the save.
 */
import { describe, expect, it } from "vitest";
import { parseOfficeIntake } from "@/lib/jobs/office-intake";
import { makeSafeStateFromResponse } from "@/lib/jobs/intake-make-safe";

const base = {
  propertyAddress: "12 O'Connell Street, Parramatta NSW",
  propertyPostcode: "2150",
  clientType: "CLIENT",
  claimType: "WATER",
};

describe("parseOfficeIntake keeps text as typed (RA-8515)", () => {
  it("keeps an apostrophe in a name and an address", () => {
    const parsed = parseOfficeIntake({ ...base, insuredName: "Pat O'Brien" });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.data.insuredName).toBe("Pat O'Brien");
    expect(parsed.data.propertyAddress).toBe("12 O'Connell Street, Parramatta NSW");
  });

  it("keeps < and & in office notes", () => {
    const parsed = parseOfficeIntake({ ...base, officeNotes: "RH < 40% & falling <b>bold</b>" });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.data.officeNotes).toBe("RH < 40% & falling <b>bold</b>");
  });

  it("still removes the characters Postgres rejects", () => {
    const parsed = parseOfficeIntake({ ...base, officeNotes: `a${String.fromCharCode(0)}b\uD800c` });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.data.officeNotes).toBe("abc");
  });

  it("still caps the length", () => {
    const parsed = parseOfficeIntake({ ...base, insuredName: "x".repeat(500) });
    expect(parsed.ok && parsed.data.insuredName?.length).toBe(200);
  });
});

describe("parseOfficeIntake email length", () => {
  const email = `${"A".repeat(63)}@${("b".repeat(59) + ".").repeat(3)}example.co`;

  it("rejects a 255-character email even when its first 254 characters are valid", () => {
    const parsed = parseOfficeIntake({ ...base, insuredEmail: email + "m" });
    expect(parsed).toEqual({ ok: false, fields: { insuredEmail: "Enter a valid email address" } });
  });

  it.each(["jane\u0000@example.com", "jane\uD800@example.com"])(
    "rejects %j instead of cleaning it into another address",
    (insuredEmail) => {
      expect(parseOfficeIntake({ ...base, insuredEmail })).toEqual({
        ok: false,
        fields: { insuredEmail: "Enter a valid email address" },
      });
    },
  );

  it("does not turn a look-alike letter into a plain one", () => {
    const parsed = parseOfficeIntake({ ...base, insuredEmail: "\u212Aate@Example.com" });
    expect(parsed.ok && parsed.data.insuredEmail).toBe("\u212Aate@example.com");
  });

  it.each(["a&b@example.com", "a%b@example.com", "o'brien@example.com"])("saves the job with %s", (insuredEmail) => {
    const parsed = parseOfficeIntake({ ...base, insuredEmail });
    expect(parsed.ok && parsed.data.insuredEmail).toBe(insuredEmail);
  });

  it("keeps all 254 characters after trimming and lowercasing", () => {
    expect(email).toHaveLength(254);
    const parsed = parseOfficeIntake({ ...base, insuredEmail: `  ${email}  ` });
    expect(parsed.ok && parsed.data.insuredEmail).toBe(email.toLowerCase());
  });
});

describe("makeSafeStateFromResponse (RA-8515)", () => {
  it("reads true and false as they are", () => {
    expect(makeSafeStateFromResponse(true)).toBe("seeded");
    expect(makeSafeStateFromResponse(false)).toBe("not-seeded");
  });

  it("never reads null or a missing value as seeded", () => {
    expect(makeSafeStateFromResponse(null)).toBe("unknown");
    expect(makeSafeStateFromResponse(undefined)).toBe("unknown");
  });
});
