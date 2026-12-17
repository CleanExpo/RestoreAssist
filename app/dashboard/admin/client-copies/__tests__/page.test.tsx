// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getServerSession, findUnique, findMany } = vi.hoisted(() => ({
  getServerSession: vi.fn(),
  findUnique: vi.fn(),
  findMany: vi.fn(),
}));
vi.mock("next-auth", () => ({ getServerSession }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", () => ({
  prisma: { user: { findUnique }, selfHostedCopy: { findMany } },
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT:${to}`);
  },
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

import ClientCopiesPage from "../page";

function signIn(id: string, role = "ADMIN") {
  getServerSession.mockResolvedValue({ user: { id, role } });
  findUnique.mockResolvedValue({ id, role, organizationId: "org_1" });
}

beforeEach(() => {
  vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", "staff_1");
  findMany.mockReset().mockResolvedValue([
    {
      licenceId: "lic_test_1",
      version: "abc123",
      healthy: false,
      lastSeenAt: new Date("2026-12-17T01:00:00Z"),
    },
  ]);
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe("Client copies", () => {
  it("lists each copy for a platform operator", async () => {
    signIn("staff_1");
    render(await ClientCopiesPage());
    expect(screen.getByRole("row", { name: /lic_test_1 abc123 needs attention/i })).toBeInTheDocument();
  });

  it("says so when no copy has reported", async () => {
    signIn("staff_1");
    findMany.mockResolvedValue([]);
    render(await ClientCopiesPage());
    expect(screen.getByText(/no client copy has reported yet/i)).toBeInTheDocument();
  });

  it("refuses a business owner, a listed person who is not ADMIN, and an empty list", async () => {
    signIn("owner_1");
    await expect(ClientCopiesPage()).rejects.toThrow("NEXT_NOT_FOUND");
    signIn("staff_1", "MANAGER");
    await expect(ClientCopiesPage()).rejects.toThrow("NEXT_REDIRECT");
    vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", "");
    signIn("staff_1");
    await expect(ClientCopiesPage()).rejects.toThrow("NEXT_NOT_FOUND");
    expect(findMany).not.toHaveBeenCalled();
  });
});
