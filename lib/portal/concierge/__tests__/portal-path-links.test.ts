import { describe, expect, it } from "vitest";
import { isSafePortalPath, splitPortalPathLinks } from "../portal-path-links";

describe("portal path linkify", () => {
  it("allows client portal paths", () => {
    expect(isSafePortalPath("/portal/recovery")).toBe(true);
    expect(isSafePortalPath("/portal/help/access")).toBe(true);
  });

  it("rejects dashboard paths", () => {
    expect(isSafePortalPath("/dashboard/billing")).toBe(false);
  });

  it("splits mixed text", () => {
    const parts = splitPortalPathLinks(
      "Go to /portal/recovery or /dashboard/nope.",
    );
    const links = parts.filter((p) => p.type === "link");
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ href: "/portal/recovery" });
  });
});