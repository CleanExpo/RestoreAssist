/**
 * RA-8350: the parts of the two storage routes that need no database. Who may
 * open which file is proven on a real database in
 * app/api/storage/__tests__/media-delivery-tenancy.integration.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getServerSession, findFirst } = vi.hoisted(() => ({
  getServerSession: vi.fn(),
  findFirst: vi.fn(),
}));
vi.mock("next-auth", () => ({ getServerSession }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", () => ({ prisma: { mediaAsset: { findFirst } } }));

import { NextRequest } from "next/server";
import { GET as getFile } from "../route";
import { GET as getThumbnail } from "../../thumbnail/route";

beforeEach(() => {
  getServerSession.mockReset().mockResolvedValue({ user: { id: "u1" } });
  findFirst.mockReset().mockResolvedValue({ storagePath: "stored/pic" });
  vi.stubEnv("CLOUDINARY_CLOUD_NAME", "demo-cloud");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.each([
  ["file", getFile, "q_auto,f_auto"],
  ["thumbnail", getThumbnail, "w_480,h_480,q_auto,f_auto"],
] as const)("GET /api/storage/%s", (name, GET, transform) => {
  const open = (query: string) =>
    GET(new NextRequest(`http://localhost/api/storage/${name}${query}`));

  it("asks a signed-out visitor to sign in, without looking anything up", async () => {
    getServerSession.mockResolvedValue(null);
    const res = await open("?path=stored/pic");
    expect(res.status).toBe(401);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it.each(["", "?path=", "?path=%20"])("needs a path: %j", async (query) => {
    const res = await open(query);
    expect(res.status).toBe(422);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it("builds the address from the stored record, not from the request", async () => {
    const res = await open("?path=requested/other");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      `https://res.cloudinary.com/demo-cloud/image/upload/${transform}/stored/pic`,
    );
  });

  it("does not redirect when the lookup fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    findFirst.mockRejectedValue(new Error("secret database detail"));
    const res = await open("?path=stored/pic");
    expect(res.status).toBe(500);
    expect(res.headers.get("location")).toBeNull();
    expect(await res.text()).not.toContain("secret database detail");
  });

  it("does not redirect when the image host is not configured", async () => {
    vi.stubEnv("CLOUDINARY_CLOUD_NAME", "");
    vi.stubEnv("CLOUDINARY_URL", "");
    const res = await open("?path=stored/pic");
    expect(res.status).toBe(422);
    expect(res.headers.get("location")).toBeNull();
  });
});
