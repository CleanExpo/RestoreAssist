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

  // The invite route answers 409 for an invite carrying an unsupported role and
  // 400 for a missing token: permanent answers. Calling them temporary would
  // show "try again" for ever and hide the route's own message.
  it.each([400, 401, 403, 409, 422])(
    "%i is a permanent refusal, never a retry loop",
    (status) => {
      expect(linkReplyKind(status)).toBe("invalid");
    },
  );
});
