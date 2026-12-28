// @vitest-environment jsdom
/**
 * RA-8667 review round 4: every dashboard page sits in AccountScope, so a page's
 * own state (the Team page's payment due flag, the floor plan panel's "not
 * switched on" reply) belongs to one signed-in account. This fails if the
 * dashboard layout stops wrapping its pages in the scope, or if a page keeps
 * its state when a different account signs in.
 */
import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import { useState, type ReactElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

const { sessionRef } = vi.hoisted(() => ({
  sessionRef: { current: { data: { user: { id: "owner_a", role: "ADMIN" } } } as unknown },
}));
const { fetchedFor, reload } = vi.hoisted(() => ({ fetchedFor: { id: "owner_a" }, reload: vi.fn() }));
vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: fetchedFor }) }));
vi.mock("next/navigation", () => ({ usePathname: () => "/dashboard" }));
vi.mock("@/lib/auth/reload-for-account", () => ({ reloadForAccount: reload }));
vi.mock("next-auth/react", () => ({ useSession: () => sessionRef.current }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  isAllowlistedPlatformSupportOperator: () => false,
}));
vi.mock("@/app/dashboard/DashboardShell", () => ({
  default: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

import DashboardLayout from "@/app/dashboard/layout";
import { useScopedAccountId } from "@/components/addons/account-scope";

let mounts = 0;
function PageProbe() {
  // Throws outside AccountScope, so rendering at all proves the layout scopes it.
  const accountId = useScopedAccountId();
  const [mount] = useState(() => ++mounts);
  return <p data-testid="page">{`${accountId}:${mount}`}</p>;
}

describe("dashboard layout", () => {
  it("puts every page in AccountScope, fresh for each signed-in account", async () => {
    // A fresh tree each time, as a session change re-renders the layout's
    // client parts in the app (a reused element would be skipped by React).
    const tree = async () =>
      (await DashboardLayout({ children: <PageProbe /> })) as ReactElement;
    const view = render(await tree());
    expect(screen.getByTestId("page")).toHaveTextContent("owner_a:1");

    view.rerender(await tree());
    expect(screen.getByTestId("page")).toHaveTextContent("owner_a:1");

    sessionRef.current = { data: { user: { id: "owner_b", role: "ADMIN" } } };
    view.rerender(await tree());
    // What the server fetched is still the last account's, so none of it shows.
    expect(screen.queryByTestId("page")).toBeNull();
    expect(reload).toHaveBeenCalledOnce();

    fetchedFor.id = "owner_b";
    view.rerender(await tree());
    expect(screen.getByTestId("page")).toHaveTextContent("owner_b:2");
  });
});
