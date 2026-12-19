/**
 * RA-9030: /start and /trial stamp the first touch. Behind the production
 * listener the request URL carries the listener address, so the site's own
 * host has to come from the forwarded headers. Otherwise a visitor who clicks
 * a link on our own pages is stored as sent by an outside site.
 */
import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { GET as startTrial } from "@/app/start/route";
import { GET as trialAlias } from "@/app/trial/route";
import { FIRST_TOUCH_COOKIE, parseFirstTouch } from "../attribution";

function stampedTouch(headers: Record<string, string>, handler = startTrial) {
  const response = handler(
    new NextRequest("https://0.0.0.0:3000/start?ref=partner", { headers }),
  );
  expect(response.headers.get("location")).toBe("/signup?ref=partner");
  // Read it back the way sign-up does: from the Cookie header of the next request.
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
  const next = new NextRequest("https://0.0.0.0:3000/signup", { headers: { cookie } });
  return parseFirstTouch(next.cookies.get(FIRST_TOUCH_COOKIE)?.value);
}

describe("first touch at the trial entry", () => {
  it.each([
    ["forwarded host", { "x-forwarded-host": "restoreassist.app" }],
    ["host", { host: "restoreassist.app" }],
  ])("does not store our own page as an outside source (%s)", (_name, host) => {
    for (const handler of [startTrial, trialAlias]) {
      const touch = stampedTouch(
        { ...host, referer: "https://restoreassist.app/pricing" },
        handler,
      );
      expect(touch?.ref).toBe("partner");
      expect(touch?.referrer).toBeUndefined();
    }
  });

  it("stores an outside source", () => {
    const touch = stampedTouch({
      host: "restoreassist.app",
      referer: "https://chatgpt.com/c/1",
    });
    expect(touch?.referrer).toBe("chatgpt.com");
  });
});
