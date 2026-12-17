import { afterEach, describe, expect, it, vi } from "vitest";

import { ownServerAddress } from "../server-address";

afterEach(() => vi.unstubAllEnvs());

describe("ownServerAddress", () => {
  it("is the copy's own address, without a trailing slash", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://jobs.example.com.au/");
    expect(ownServerAddress()).toBe("https://jobs.example.com.au");
  });

  it("drops anything that is not the address itself", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://user:pw@jobs.example.com.au/x?token=abc#y");
    expect(ownServerAddress()).toBe("https://jobs.example.com.au");
  });

  it.each([
    ["unset", undefined],
    ["blank", "  "],
    ["not an address", "jobs.example.com.au"],
    ["not a web address", "javascript:alert(1)"],
    ["the shared site, which is never a client's own server", "https://restoreassist.app"],
  ])("is null when the setting is %s", (_name, value) => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", value);
    expect(ownServerAddress()).toBeNull();
  });
});
