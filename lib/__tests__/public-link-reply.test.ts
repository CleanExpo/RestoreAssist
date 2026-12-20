// UNI-4169: one rule decides whether a failed reply on a token link means
// the link is bad or the problem is temporary. Every token page calls it.
import { describe, expect, it } from "vitest";
import { linkReplyKind } from "@/lib/public-link-reply";

describe("linkReplyKind", () => {
  it.each([404, 410])("%i means the link is invalid", (status) => {
    expect(linkReplyKind(status)).toBe("invalid");
  });

  it.each([408, 425, 429, 500, 502, 503, 504])(
    "%i is temporary: the link still works once it clears",
    (status) => {
      expect(linkReplyKind(status)).toBe("temporary");
    },
  );

  it("an unexpected 4xx is temporary, never a dead link", () => {
    expect(linkReplyKind(400)).toBe("temporary");
  });
});
