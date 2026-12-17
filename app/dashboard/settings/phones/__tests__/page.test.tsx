// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import QRCode from "qrcode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getServerSession } = vi.hoisted(() => ({ getServerSession: vi.fn() }));
vi.mock("next-auth", () => ({ getServerSession }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT:${to}`);
  },
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

import PhonesPage from "../page";

beforeEach(() => {
  getServerSession.mockResolvedValue({ user: { id: "tech_1", role: "USER" } });
  vi.stubEnv("SELF_HOSTED", "true");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://jobs.example.com.au");
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe("Connect a phone", () => {
  it("gives any signed-in staff member a code for this server's sign-in page only", async () => {
    render(await PhonesPage());
    expect(screen.getByRole("img")).toHaveAttribute(
      "src",
      await QRCode.toDataURL("https://jobs.example.com.au/login", { width: 256 }),
    );
    expect(screen.getByText("https://jobs.example.com.au")).toBeInTheDocument();
  });

  it("says the address is not set, with no code and no restoreassist.app", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
    const { container } = render(await PhonesPage());
    expect(screen.getByRole("alert")).toHaveTextContent(/address is not set/i);
    expect(screen.queryByRole("img")).toBeNull();
    expect(container.innerHTML).not.toContain("restoreassist.app");
  });

  it("sends a signed-out visitor to sign in", async () => {
    getServerSession.mockResolvedValue(null);
    await expect(PhonesPage()).rejects.toThrow("NEXT_REDIRECT:/login");
  });

  it("does not exist on the shared deployment", async () => {
    vi.stubEnv("SELF_HOSTED", "");
    await expect(PhonesPage()).rejects.toThrow("NEXT_NOT_FOUND");
  });
});
