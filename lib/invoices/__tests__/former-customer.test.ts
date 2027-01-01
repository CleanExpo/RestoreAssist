import { describe, expect, it } from "vitest";
import { carriedOver, sameDetail, withoutFormer } from "../former-customer";

describe("the same detail, written another way", () => {
  it.each([
    ["phone", "0412 345 678", "+61 412 345 678"],
    ["phone", "(07) 3000 1111", "+61 (0)7 3000 1111"],
    ["phone", "021 555 0101", "+64 21 555 0101"],
    ["phone", "0011 61 412 345 678", "0412-345-678"],
    ["name", "Mock Pty. Ltd.", "MOCK PTY LTD"],
    ["address", "1/23 Main St", "1 / 23 main st."],
    ["abn", "12 345 678 901", "12345678901"],
  ] as const)("%s: %s is %s", (field, a, b) => {
    expect(sameDetail(field, a, b)).toBe(true);
  });

  it.each([
    ["address", "1/23 Main St", "123 Main St"],
    ["address", "12 3rd Ave", "123rd Ave"],
    ["address", "Unit 1, 2 Example St", "Unit 12 Example St"],
    ["name", "Site 1-2", "Site 12"],
    ["phone", "0412 345 678", "0412 345 679"],
    ["phone", "+1 412 345 678", "0412 345 678"],
  ] as const)("%s: %s is not %s", (field, a, b) => {
    expect(sameDetail(field, a, b)).toBe(false);
  });
});

it("keeps an address typed for the new customer, and takes off the old phone", () => {
  const former = { name: "A", email: "a@x.test", phone: "0412 345 678", address: "123 Main St", abn: "" };
  const now = { name: "B", email: "b@x.test", phone: "+61 412 345 678", address: "1/23 Main St", abn: "" };
  expect(carriedOver(former, now)).toEqual(["phone"]);
  expect(withoutFormer(former, now)).toEqual({ ...now, phone: "" });
});
