/**
 * A tagged visit is credited to its tag, not to its referrer: an assistant
 * link with utm_source and no referrer, or a Google Ads click (gclid, stored
 * as source "google-ads"), used to be stored as "direct".
 */
import { describe, expect, it } from "vitest";
import { externalReferrerHost, firstTouchFromUrl } from "../attribution";
import { bucketReferrerHost, funnelAttributionFields } from "../signup-funnel";

describe("funnel source column", () => {
  it("credits utm_source=chatgpt.com with no referrer to ChatGPT", () => {
    expect(funnelAttributionFields({ source: "chatgpt.com" }).referrerHost).toBe("chatgpt.com");
  });

  it("credits a plain assistant name in utm_source", () => {
    expect(funnelAttributionFields({ source: "perplexity" }).referrerHost).toBe("perplexity.ai");
    expect(funnelAttributionFields({ source: "Claude" }).referrerHost).toBe("claude.ai");
  });

  it("credits a Google Ads click to its own column, not direct", () => {
    const touch = firstTouchFromUrl({
      searchParams: new URLSearchParams("gclid=abc123"),
      referrer: null,
      siteHost: "restoreassist.app",
      landing: "/signup",
    });
    expect(funnelAttributionFields(touch).referrerHost).toBe("google-ads");
  });

  it("puts the tag ahead of the referrer", () => {
    expect(
      funnelAttributionFields({ source: "chatgpt.com", referrer: "www.google.com" }).referrerHost,
    ).toBe("chatgpt.com");
  });

  it("does not call a tagged visit direct when the tag is unknown", () => {
    expect(funnelAttributionFields({ source: "newsletter" }).referrerHost).toBe("other");
  });

  it("still uses the referrer when there is no tag", () => {
    expect(funnelAttributionFields({ referrer: "chatgpt.com" }).referrerHost).toBe("chatgpt.com");
    expect(funnelAttributionFields(null).referrerHost).toBe("direct");
  });
});

describe("own site is not an outside source", () => {
  it("drops www and other subdomains of the site host", () => {
    expect(externalReferrerHost("https://www.restoreassist.app/pricing", "restoreassist.app")).toBeUndefined();
    expect(externalReferrerHost("https://restoreassist.app/", "www.restoreassist.app")).toBeUndefined();
    expect(externalReferrerHost("https://docs.restoreassist.app/x", "restoreassist.app")).toBeUndefined();
    expect(externalReferrerHost("https://chatgpt.com/", "restoreassist.app")).toBe("chatgpt.com");
  });

  it("buckets our own hosts as direct, not other", () => {
    expect(bucketReferrerHost("www.restoreassist.app")).toBe("direct");
    expect(bucketReferrerHost("restoreassist.app")).toBe("direct");
  });
});
