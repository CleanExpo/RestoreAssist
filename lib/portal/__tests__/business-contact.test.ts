import { describe, expect, it, vi } from "vitest";
import { pickBusinessContact, telHref } from "../business-contact";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

describe("pickBusinessContact", () => {
  const user = { businessName: " Team ", businessPhone: " 0400 123 456 " };

  it("prefers trimmed trading name and organisation phone", () => {
    expect(pickBusinessContact({
      ...user,
      organization: { tradingName: " Acme ", name: "Legal", phone: " 07 5555 1234 " },
    })).toEqual({ name: "Acme", phone: "07 5555 1234" });
  });

  it("skips blank values independently", () => {
    expect(pickBusinessContact({
      ...user,
      organization: { tradingName: " ", name: " Legal ", phone: " " },
    })).toEqual({ name: "Legal", phone: "0400 123 456" });
    expect(pickBusinessContact(user).name).toBe("Team");
    expect(pickBusinessContact(null)).toEqual({ name: null, phone: null });
  });
});

it("keeps only digits and a leading plus in call links", () => {
  expect(telHref(" +61 7 5555-1234 ")).toBe("tel:+61755551234");
  expect(telHref("(07) 5555+1234")).toBe("tel:0755551234");
});
