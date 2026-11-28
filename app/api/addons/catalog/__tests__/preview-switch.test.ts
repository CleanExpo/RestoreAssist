/**
 * RA-8667 item 2: PUT /api/addons/catalog, the "Preview as customer" switch.
 * Platform support staff only. It sets or clears one cookie and writes nothing.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", () => ({ prisma: { user: { findUnique: vi.fn() } } }));
vi.mock("@/lib/stripe", () => ({
  stripe: new Proxy({}, { get: () => { throw new Error("stripe reached"); } }),
}));

import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { PUT } from "../route";
import {
  ADDON_PREVIEW_COOKIE,
  ADDON_PREVIEW_MAX_AGE_SECONDS,
} from "@/lib/billing/addon-preview-guard";

const mockSession = getServerSession as unknown as ReturnType<typeof vi.fn>;
const findUnique = prisma.user.findUnique as unknown as ReturnType<typeof vi.fn>;

const put = (body: unknown, headers: Record<string, string> = {}) =>
  PUT(
    new NextRequest("http://localhost/api/addons/catalog", {
      method: "PUT",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
const signedIn = (id: string, role = "ADMIN") =>
  mockSession.mockResolvedValue({ user: { id, role } });

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", "founder-1");
  findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
    id: where.id,
    role: "ADMIN",
    organizationId: "org1",
  }));
});

describe("PUT /api/addons/catalog", () => {
  it("turns on for platform support staff: a cookie for that account, for two hours", async () => {
    signedIn("founder-1");
    vi.stubEnv("NODE_ENV", "production");
    const res = await put({ on: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ previewSwitch: { on: true } });
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toContain(`${ADDON_PREVIEW_COOKIE}=founder-1`);
    expect(cookie).toContain(`Max-Age=${ADDON_PREVIEW_MAX_AGE_SECONDS}`);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Secure/i);
    expect(cookie).toMatch(/SameSite=lax/i);
    expect(ADDON_PREVIEW_MAX_AGE_SECONDS).toBe(7200);
  });

  it("turns off: clears the cookie", async () => {
    signedIn("founder-1");
    const res = await put({ on: false }, { cookie: `${ADDON_PREVIEW_COOKIE}=founder-1` });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain(`${ADDON_PREVIEW_COOKIE}=;`);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  describe.each([true, false])("on: %s is refused, with no cookie set", (on) => {
    async function refused(status: number, headers: Record<string, string> = {}) {
      const res = await put({ on }, { cookie: `${ADDON_PREVIEW_COOKIE}=founder-1`, ...headers });
      expect(res.status).toBe(status);
      expect(res.headers.get("set-cookie")).toBeNull();
    }

    it("signed out", async () => {
      mockSession.mockResolvedValue(null);
      await refused(401);
    });
    it("a business owner (ADMIN, not on the allowlist)", async () => {
      signedIn("owner-1");
      await refused(403);
    });
    it("a manager and a technician", async () => {
      signedIn("manager-1", "MANAGER");
      await refused(403);
      signedIn("tech-1", "USER");
      await refused(403);
    });
    it("an allowlisted account that is not ADMIN", async () => {
      signedIn("founder-1", "USER");
      await refused(403);
    });
    it("a demoted ADMIN with a stale session", async () => {
      signedIn("founder-1");
      findUnique.mockResolvedValue({ id: "founder-1", role: "USER", organizationId: "org1" });
      await refused(403);
    });
    it("an unset allowlist, in development too", async () => {
      signedIn("founder-1");
      vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", "");
      await refused(403);
      vi.stubEnv("NODE_ENV", "development");
      await refused(403);
    });
    it("the iOS app", async () => {
      signedIn("founder-1");
      await refused(403, { "x-capacitor-platform": "ios" });
    });
    it("a request from another site", async () => {
      signedIn("founder-1");
      await refused(403, { origin: "https://evil.example", host: "localhost" });
    });
  });

  it("refuses a body that does not say true or false", async () => {
    signedIn("founder-1");
    for (const body of [{}, { on: "true" }, { on: 1 }, null, "not json"]) {
      const res = await put(body);
      expect(res.status).toBe(400);
      expect(res.headers.get("set-cookie")).toBeNull();
    }
  });
});
