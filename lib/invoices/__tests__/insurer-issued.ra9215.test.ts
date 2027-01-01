/** RA-9215: what the restorer records must be what the insurer's invoice says. */
import { describe, expect, it } from "vitest";
import { validateRcti } from "../insurer-issued";

const BASE = { rctiNumber: "RCTI-1", issueDate: "2026-12-10", subtotalExGST: 10000 };
const gst = (extra: object, country: "AU" | "NZ" = "AU") => {
  const r = validateRcti({ ...BASE, ...extra }, country);
  return r.ok ? r.value.gstAmount : r.error;
};

describe("validateRcti", () => {
  it("works out blank GST, and keeps a lower printed figure", () => {
    expect(gst({})).toBe(1000);
    expect(gst({}, "NZ")).toBe(1500);
    expect(gst({ gstAmount: 0 })).toBe(0); // GST-free supply
    expect(gst({ gstAmount: 400 })).toBe(400); // part of the work is GST-free
    expect(gst({ gstAmount: 1001 })).toBe(1001); // the insurer rounded by line
  });

  it("refuses a reason it can't keep whole", () => {
    const reason = (n: number) => validateRcti({ ...BASE, overrideReason: "r".repeat(n) }, "AU");
    expect(reason(500)).toMatchObject({ ok: true, value: { overrideReason: "r".repeat(500) } });
    expect(reason(501)).toMatchObject({ ok: false, error: expect.stringContaining("500 characters") });
  });

  it("refuses more GST than the rate allows", () => {
    expect(gst({ gstAmount: 1500 })).toMatch(/GST/);
  });

  it.each(["1e2", "0x10", " 12 ", "12.0", true])("refuses %s as an amount in cents", (v) => {
    expect(validateRcti({ ...BASE, subtotalExGST: v }, "AU").ok).toBe(false);
  });

  it.each([0, "0", "", null, "2026-02-30", "10/12/2026"])("refuses %s as a date", (v) => {
    expect(validateRcti({ ...BASE, issueDate: v }, "AU").ok).toBe(false);
  });
});
