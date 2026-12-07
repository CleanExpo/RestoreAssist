import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { PROVIDER_CONFIG } from "@/lib/integrations/oauth-handler";
import { OAUTH_PROVIDER_NAMES } from "@/lib/integrations/oauth-callback-failure";

describe("OAuth provider names used by the page", () => {
  it("match the server's provider list exactly", () => {
    const server = Object.fromEntries(
      Object.entries(PROVIDER_CONFIG).map(([key, value]) => [key.toLowerCase(), value.name]),
    );
    expect(OAUTH_PROVIDER_NAMES).toEqual(server);
  });
});
