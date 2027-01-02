import { describe, expect, it } from "vitest";
import { phoneInText } from "../contact-email";

describe("phoneInText", () => {
  it.each([
    ["Ph 0400 123 456, jo@example.com", "0400 123 456"],
    ["jo@example.com +61 400 123 456", "+61 400 123 456"],
    ["(07) 3123 4567", "(07) 3123 4567"],
    ["+64 21 123 456", "+64 21 123 456"],
    ["1300 123 456", "1300 123 456"],
    ["ABN 51 824 753 556, 0400 123 456", "0400 123 456"],
  ])("reads %s", (text, phone) => expect(phoneInText(text)).toBe(phone));

  it.each(["bob12345@example.com", "0400123456@example.com", "ABN 51 824 753 556", "ACN 004 085 616", "CLM-0400123456", "2026-12-01", "", null])(
    "finds none in %s",
    (text) => expect(phoneInText(text)).toBeNull(),
  );
});
