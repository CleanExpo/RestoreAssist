import { describe, expect, it } from "vitest";
import {
  bucketReferrerHost,
  utcWeekStart,
  weeklyFunnelTable,
} from "../signup-funnel";

describe("sign-up referrer buckets", () => {
  it("maps assistant hosts and treats a missing host as direct", () => {
    expect(bucketReferrerHost(null)).toBe("direct");
    expect(bucketReferrerHost("www.chatgpt.com")).toBe("chatgpt.com");
    expect(bucketReferrerHost("chat.openai.com")).toBe("chatgpt.com");
    expect(bucketReferrerHost("www.perplexity.ai")).toBe("perplexity.ai");
    expect(bucketReferrerHost("grok.com")).toBe("grok.com");
    expect(bucketReferrerHost("gemini.google.com")).toBe("gemini.google.com");
    expect(bucketReferrerHost("claude.ai")).toBe("claude.ai");
    expect(bucketReferrerHost("copilot.microsoft.com")).toBe("copilot.microsoft.com");
    expect(bucketReferrerHost("www.google.com.au")).toBe("google");
    expect(bucketReferrerHost("intranet.local")).toBe("other");
  });

  it("does not call Gemini a plain Google visit", () => {
    expect(bucketReferrerHost("gemini.google.com")).not.toBe("google");
  });
});

describe("weekly funnel table", () => {
  it("counts trials started and views in the UTC week they happened", () => {
    const now = new Date("2026-12-09T10:00:00.000Z");
    const table = weeklyFunnelTable(
      [
        {
          eventName: "signup_succeeded",
          referrerHost: "chatgpt.com",
          createdAt: new Date("2026-12-09T01:00:00.000Z"),
        },
        {
          eventName: "signup_viewed",
          referrerHost: "chatgpt.com",
          createdAt: new Date("2026-12-08T01:00:00.000Z"),
        },
        {
          eventName: "signup_succeeded",
          referrerHost: "direct",
          createdAt: new Date("2026-12-01T01:00:00.000Z"),
        },
      ],
      now,
      8,
    );
    expect(utcWeekStart(now)).toBe("2026-12-07");
    expect(table[0].weekStart).toBe("2026-12-07");
    expect(table[0].started["chatgpt.com"]).toBe(1);
    expect(table[0].viewed["chatgpt.com"]).toBe(1);
    expect(table[1].weekStart).toBe("2026-11-30");
    expect(table[1].started.direct).toBe(1);
    expect(table).toHaveLength(8);
  });
});
