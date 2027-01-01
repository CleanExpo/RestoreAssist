import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { GET as startTrial } from "@/app/start/route";
import { GET as trialAlias } from "@/app/trial/route";
import {
  absoluteTrialUrl,
  trialSignupPath,
  TRIAL_ENTRY_PATH,
} from "@/lib/agent/trial-link";

describe("trial link", () => {
  it("sends a bare visit to sign-up, where the trial is granted", () => {
    expect(trialSignupPath(new URLSearchParams())).toBe("/signup");
    expect(absoluteTrialUrl()).toBe("https://restoreassist.app/start");
    expect(TRIAL_ENTRY_PATH).toBe("/start");
  });

  it("keeps a referral and UTM keys", () => {
    const params = new URLSearchParams({
      ref: "partner",
      utm_source: "assistant",
      utm_medium: "mcp",
      utm_campaign: "trial",
    });
    expect(trialSignupPath(params)).toBe(
      "/signup?ref=partner&utm_source=assistant&utm_medium=mcp&utm_campaign=trial",
    );
    expect(absoluteTrialUrl(params)).toBe(
      "https://restoreassist.app/start?ref=partner&utm_source=assistant&utm_medium=mcp&utm_campaign=trial",
    );
  });

  it("drops tokens and anything that is not a campaign key", () => {
    const params = new URLSearchParams({
      ref: "ok",
      invite: "abc",
      token: "secret",
      next: "https://evil.example",
      utm_source: "newsletter",
    });
    expect(trialSignupPath(params)).toBe("/signup?ref=ok&utm_source=newsletter");
  });

  it("redirects /start and /trial to sign-up, keeping only campaign keys", () => {
    const started = startTrial(
      new NextRequest("https://restoreassist.app/start?ref=a&token=no"),
    );
    expect(started.status).toBe(307);
    expect(started.headers.get("location")).toBe("/signup?ref=a");
    // RA-9288: a campaign is remembered only after the visitor allows it.
    expect(started.headers.get("set-cookie")).toBeNull();

    const alias = trialAlias(new NextRequest("https://restoreassist.app/trial"));
    expect(alias.status).toBe(307);
    expect(alias.headers.get("location")).toBe("/signup");
  });

  it("never builds the Location from the request origin", () => {
    // Behind the production listener the request URL carries the listener
    // address, not the public host. A Location built from that origin sent
    // browsers to https://0.0.0.0:3000/signup.
    for (const handler of [startTrial, trialAlias]) {
      const response = handler(
        new NextRequest("https://0.0.0.0:3000/start?ref=partner&utm_source=assistant"),
      );
      expect(response.status).toBe(307);
      const location = response.headers.get("location") ?? "";
      expect(location).toBe("/signup?ref=partner&utm_source=assistant");
      expect(location).not.toMatch(/0\.0\.0\.0|^https?:/);
    }
  });

  it("strips control characters and very long values", () => {
    const params = new URLSearchParams({
      ref: " bad\nid ",
      utm_campaign: "x".repeat(500),
    });
    const path = trialSignupPath(params);
    expect(path.startsWith("/signup?")).toBe(true);
    expect(path).not.toContain("\n");
    expect(path).toContain("ref=badid");
    const campaign = new URLSearchParams(path.split("?")[1]).get("utm_campaign");
    expect(campaign).toHaveLength(200);
  });
});
