// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

// RA-8908 - the staff verdict a page reads is the server layout's own, so a
// business owner (also ADMIN) is not treated as RestoreAssist staff.

const session = vi.hoisted(() => ({ user: { id: "owner-1", role: "ADMIN" } }));
vi.mock("next-auth", () => ({ getServerSession: vi.fn(async () => session) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("../DashboardShell", () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/addons/account-scope", () => ({
  AccountScope: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  AccountPageScope: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/addons/AddonPreviewControl", () => ({
  AddonPreviewControl: () => null,
}));

import DashboardLayout from "../layout";
import { useIsPlatformOperator } from "../PlatformOperatorContext";

function Probe() {
  return <p>staff: {String(useIsPlatformOperator())}</p>;
}

const show = async () => render(await DashboardLayout({ children: <Probe /> }));

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe("dashboard layout staff verdict", () => {
  it("is false for a business owner who is not on the support list", async () => {
    vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", "someone-else");
    await show();
    expect(screen.getByText("staff: false")).toBeInTheDocument();
  });

  it("is true for an administrator on the support list", async () => {
    vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", "owner-1");
    await show();
    expect(screen.getByText("staff: true")).toBeInTheDocument();
  });
});
