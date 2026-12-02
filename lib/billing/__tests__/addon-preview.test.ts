/**
 * RA-8667 item 2: who may use "Preview as customer", and what it answers. The
 * real allowlist and admin checks run; only the database row is a stand-in.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// RA-8845: this suite exercises the Floor Plan Underlay pack as it will work
// once a fetched listing plan can be saved. Both flag exports are set to that
// state together (never one without the other); the env switch still decides.
vi.mock("@/lib/sketch/underlay-import-flag", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/lib/sketch/underlay-import-flag")>();
  return {
    ...real,
    UNDERLAY_URL_SAVE_BUILT: true,
    isUnderlayUrlImportEnabled: (
      raw: string | undefined = process.env.NEXT_PUBLIC_UNDERLAY_URL_IMPORT,
    ) => real.parseUnderlayUrlImportEnv(raw),
  };
});
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", () => ({ prisma: { user: { findUnique: vi.fn() } } }));

import { prisma } from "@/lib/prisma";
import { RECURRING_ADDONS } from "@/lib/billing/addon-registry";
import { addonAccess, addonControl, addonFeatureLive } from "@/lib/billing/addon-access";
import { addonPreviewState, previewAccess, PREVIEW_OWNER } from "@/lib/billing/addon-preview";
import { ADDON_PREVIEW_COOKIE } from "@/lib/billing/addon-preview-guard";

const findUnique = prisma.user.findUnique as unknown as ReturnType<typeof vi.fn>;
const OFF = { available: false, on: false };

function request(opts: { cookieFor?: string; cookie?: string; headers?: Record<string, string> } = {}) {
  const cookie =
    opts.cookie ??
    (opts.cookieFor ? `${ADDON_PREVIEW_COOKIE}=${encodeURIComponent(opts.cookieFor)}` : "");
  return new NextRequest("http://localhost/api/addons/catalog", {
    headers: { ...(cookie ? { cookie } : {}), ...opts.headers },
  });
}
const session = (id: string, role = "ADMIN") =>
  ({ user: { id, role }, expires: "2099-01-01" }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", "founder-1, support-2");
  findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
    id: where.id,
    role: "ADMIN",
    organizationId: "org1",
  }));
});

describe("who may use the preview", () => {
  it("a platform support operator: available, and on only with their own cookie", async () => {
    expect(await addonPreviewState(request(), session("founder-1"))).toEqual({
      available: true,
      on: false,
    });
    expect(
      await addonPreviewState(request({ cookieFor: "founder-1" }), session("founder-1")),
    ).toEqual({ available: true, on: true });
  });

  it("another support account's cookie does not turn it on for this one", async () => {
    expect(
      await addonPreviewState(request({ cookieFor: "support-2" }), session("founder-1")),
    ).toEqual({ available: true, on: false });
  });

  it("signed out: refused, whatever the cookie says", async () => {
    expect(await addonPreviewState(request({ cookieFor: "founder-1" }), null)).toEqual(OFF);
  });

  it.each([
    ["a business owner (ADMIN)", "owner-1", "ADMIN"],
    ["a manager", "manager-1", "MANAGER"],
    ["a technician", "tech-1", "USER"],
  ])("%s: refused with any cookie, and no database read", async (_label, id, role) => {
    for (const cookieFor of [undefined, id, "founder-1"]) {
      expect(await addonPreviewState(request({ cookieFor }), session(id, role))).toEqual(OFF);
    }
    expect(findUnique).not.toHaveBeenCalled();
  });

  it("an allowlisted account that is not ADMIN: refused", async () => {
    expect(
      await addonPreviewState(request({ cookieFor: "founder-1" }), session("founder-1", "USER")),
    ).toEqual(OFF);
  });

  it("a demoted ADMIN with a stale session: refused on the database role", async () => {
    findUnique.mockResolvedValue({ id: "founder-1", role: "USER", organizationId: "org1" });
    expect(
      await addonPreviewState(request({ cookieFor: "founder-1" }), session("founder-1")),
    ).toEqual(OFF);
  });

  it.each(["", "   ", ","])("allowlist %j: refused, with no development fallback", async (ids) => {
    for (const env of ["development", "test", "production"]) {
      vi.stubEnv("NODE_ENV", env);
      vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", ids);
      expect(
        await addonPreviewState(request({ cookieFor: "founder-1" }), session("founder-1")),
      ).toEqual(OFF);
    }
  });

  it("the iOS app: refused, by header and by user agent", async () => {
    const { IOS_SHELL_UA_TOKEN } = await import("@/lib/capacitor");
    const shells: Record<string, string>[] = [
      { "x-capacitor-platform": "ios" },
      { "user-agent": `Mozilla/5.0 ${IOS_SHELL_UA_TOKEN}` },
    ];
    for (const headers of shells) {
      expect(
        await addonPreviewState(
          request({ cookieFor: "founder-1", headers }),
          session("founder-1"),
        ),
      ).toEqual(OFF);
    }
  });

  it("a malformed cookie is off, never an error", async () => {
    for (const cookie of [
      `${ADDON_PREVIEW_COOKIE}=%E0%A4%A`,
      `${ADDON_PREVIEW_COOKIE}=`,
      `${ADDON_PREVIEW_COOKIE}=true`,
      ADDON_PREVIEW_COOKIE,
      `x${ADDON_PREVIEW_COOKIE}=founder-1`,
    ]) {
      expect(await addonPreviewState(request({ cookie }), session("founder-1"))).toEqual({
        available: true,
        on: false,
      });
    }
  });
});

describe("the preview verdict", () => {
  it.each(Object.values(RECURRING_ADDONS).map((a) => [a.sku, a] as const))(
    "%s: addonAccess's own answer for an owner with no packs, marked preview",
    (_sku, addon) => {
      const perSeat = addon.perSeat ?? false;
      expect(previewAccess({ sku: addon.sku, perSeat })).toEqual({
        ...addonAccess({
          perSeat,
          holding: "none",
          viewer: PREVIEW_OWNER,
          featureLive: addonFeatureLive(addon.sku),
        }),
        preview: true,
      });
    },
  );

  it("never draws a control that can start a checkout", () => {
    vi.stubEnv("NEXT_PUBLIC_UNDERLAY_URL_IMPORT", "1");
    for (const a of Object.values(RECURRING_ADDONS)) {
      const verdict = previewAccess({ sku: a.sku, perSeat: a.perSeat ?? false });
      expect(verdict.action).toBe("buy");
      expect(addonControl(verdict)).toBe("preview");
    }
  });

  it("addonControl: only a marked buy or add_seat becomes a preview control", () => {
    expect(addonControl({ action: "buy", preview: true })).toBe("preview");
    expect(addonControl({ action: "add_seat", preview: true })).toBe("preview");
    expect(addonControl({ action: "buy" })).toBe("checkout");
    expect(addonControl({ action: "add_seat" })).toBe("checkout");
    expect(addonControl({ action: "none", preview: true })).toBeNull();
    expect(addonControl({ action: "ask_owner", preview: true })).toBeNull();
  });
});
