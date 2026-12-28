import { beforeEach, describe, expect, it, vi } from "vitest";

const securityEvents = vi.hoisted(() => vi.fn().mockResolvedValue({ count: 0 }));

// Every table answers "nothing to delete"; only the security events are looked at.
vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy(
    {},
    {
      get: (_, table) =>
        new Proxy(
          {},
          {
            get: (_t, method) =>
              table === "securityEvent" && method === "deleteMany"
                ? securityEvents
                : async () => (method === "findMany" ? [] : { count: 0 }),
          },
        ),
    },
  ),
}));

import { cleanupOldData } from "../cleanup";

describe("the clean-up of old security events", () => {
  beforeEach(() => securityEvents.mockClear());

  it("keeps Founding Trial decisions and what clients were asked to approve", async () => {
    await cleanupOldData();
    expect(securityEvents).toHaveBeenCalledTimes(1);
    expect(securityEvents.mock.calls[0][0].where).toMatchObject({
      eventType: { notIn: ["FOUNDING_TRIAL_DECISION", "CLIENT_APPROVAL"] },
    });
  });
});
