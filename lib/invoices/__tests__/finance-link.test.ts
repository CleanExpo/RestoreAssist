import { describe, expect, it } from "vitest";
import { FINANCE_MIN_CENTS, getFinancePartnerUrl } from "../finance-link";

const env = { FINANCE_PARTNER_URL: "https://partner.example.com/apply" };

describe("getFinancePartnerUrl", () => {
  it("is off by default: no partner set means no link", () => {
    expect(getFinancePartnerUrl(500_000, "AUD", {})).toBeNull();
  });
  it("shows from $2,750 for AUD and NZD", () => {
    expect(getFinancePartnerUrl(FINANCE_MIN_CENTS, "AUD", env)).toBe(env.FINANCE_PARTNER_URL);
    expect(getFinancePartnerUrl(FINANCE_MIN_CENTS, "nzd", env)).toBe(env.FINANCE_PARTNER_URL);
  });
  it("hides below $2,750", () => {
    expect(getFinancePartnerUrl(FINANCE_MIN_CENTS - 1, "AUD", env)).toBeNull();
  });
  it("hides for other currencies", () => {
    expect(getFinancePartnerUrl(500_000, "USD", env)).toBeNull();
  });
  it("refuses a non-https or malformed partner URL", () => {
    expect(getFinancePartnerUrl(500_000, "AUD", { FINANCE_PARTNER_URL: "http://x.example" })).toBeNull();
    expect(getFinancePartnerUrl(500_000, "AUD", { FINANCE_PARTNER_URL: "not a url" })).toBeNull();
  });
});
