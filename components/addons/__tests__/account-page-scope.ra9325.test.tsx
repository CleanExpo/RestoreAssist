// @vitest-environment jsdom
/** RA-9325 - content the server fetched belongs to who it was fetched for. */
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const page = vi.hoisted(() => ({
  user: null as Record<string, unknown> | null,
  path: "/dashboard/claims",
  reload: vi.fn(),
}));
vi.mock("next-auth/react", () => ({ useSession: () => ({ data: page.user ? { user: page.user } : null }) }));
vi.mock("next/navigation", () => ({ usePathname: () => page.path }));
vi.mock("@/lib/auth/reload-for-account", () => ({ reloadForAccount: page.reload }));

import { AccountPageScope, type FetchedFor } from "../account-scope";
import { noteAccountNamed } from "@/lib/auth/session-freshness";
import {
  beginCapture,
  endOfflineSession,
  ownerForCapture,
  refreshOfflineOwner,
  setOfflineSession,
} from "@/lib/offline/account-boundary";

const HOUR = 60 * 60 * 1000;
const alice = { id: "alice", organizationId: "org1" };
const show = (fetchedFor: FetchedFor | null = { userId: "alice", organizationId: "org1" }) => (
  <AccountPageScope fetchedFor={fetchedFor}>
    <p>1 Alice St</p>
    <input aria-label="notes" />
  </AccountPageScope>
);
const type = (value: string) => fireEvent.change(screen.getByLabelText("notes"), { target: { value } });

beforeEach(() => {
  page.user = alice;
  page.path = "/dashboard/claims";
});
afterEach(() => {
  cleanup();
  endOfflineSession();
  noteAccountNamed(null);
  page.reload.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shows the last person's claims to nobody else, and fetches the page again", () => {
  const view = render(show());
  page.user = { id: "bob", organizationId: "org1" };
  view.rerender(show());
  expect(screen.queryByText("1 Alice St")).toBeNull();
  expect(page.reload).toHaveBeenCalledOnce();
  view.rerender(show({ userId: "bob", organizationId: "org1" }));
  expect(screen.getByText("1 Alice St")).toBeInTheDocument();
});

it("hides them on the very first check too", () => {
  page.user = { id: "bob", organizationId: "org1" };
  render(show());
  expect(screen.queryByText("1 Alice St")).toBeNull();
});

it("keeps what was typed when the same person moves business, until they leave the page", () => {
  const view = render(show());
  type("wall is 45%");
  page.user = { ...alice, organizationId: "org2" };
  view.rerender(show());
  expect(screen.getByLabelText("notes")).toHaveValue("wall is 45%");
  expect(screen.getByText(/moved to another business/)).toBeInTheDocument();
  expect(page.reload).not.toHaveBeenCalled();
  page.path = "/dashboard/clients";
  view.rerender(show());
  expect(screen.queryByText("1 Alice St")).toBeNull();
  expect(page.reload).toHaveBeenCalledOnce();
});

it.each([
  ["the browser's check", { ...alice, organizationId: null, organizationScopeVerified: false }, { userId: "alice", organizationId: "org1" }],
  ["the server's", { ...alice, organizationId: "org1" }, { userId: "alice" }],
])("does not call it a move when %s couldn't look the business up", (_name, user, fetchedFor) => {
  page.user = user;
  render(show(fetchedFor));
  expect(screen.queryByText(/moved to another business/)).toBeNull();
});

it("files a reading under the business of the job on the page, not the new one", async () => {
  let organizationId = "org1";
  vi.stubGlobal("fetch", vi.fn(async () =>
    new Response(JSON.stringify({ owner: { userId: "alice", organizationId, workspaceId: organizationId, workspaceOwnerId: "x" } }))));
  setOfflineSession("alice");
  await refreshOfflineOwner();
  render(show());
  organizationId = "org2";
  await refreshOfflineOwner();
  expect(ownerForCapture(beginCapture()).organizationId).toBe("org1");
  cleanup();
  expect(ownerForCapture(beginCapture()).organizationId).toBe("org2");
});

it("refuses a reading on a page whose business was never verified here", async () => {
  vi.stubGlobal("fetch", vi.fn(async () =>
    new Response(JSON.stringify({ owner: { userId: "alice", organizationId: "org2", workspaceId: "w2", workspaceOwnerId: "x" } }))));
  setOfflineSession("alice");
  await refreshOfflineOwner();
  render(show());
  expect(() => ownerForCapture(beginCapture())).toThrow(/verify your account/i);
});

it("puts the page out of sight after 12 hours unnamed, keeps what was typed, and brings it back", () => {
  noteAccountNamed();
  render(show());
  type("wall is 45%");
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + 13 * HOUR);
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
  expect(screen.getByText("1 Alice St")).not.toBeVisible();
  expect(screen.getByText(/has not reached the server for 12 hours/)).toBeVisible();
  act(() => noteAccountNamed());
  expect(screen.getByText("1 Alice St")).toBeVisible();
  expect(screen.getByLabelText("notes")).toHaveValue("wall is 45%");
});

it("won't file work begun 12 hours after the last check, but does file work begun in time", async () => {
  vi.stubGlobal("fetch", vi.fn(async () =>
    new Response(JSON.stringify({ owner: { userId: "alice", organizationId: "org1", workspaceId: "w1", workspaceOwnerId: "x" } }))));
  setOfflineSession("alice");
  await refreshOfflineOwner();
  const inTime = beginCapture();
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + 13 * HOUR);
  const late = beginCapture();
  expect(ownerForCapture(inTime).userId).toBe("alice");
  expect(() => ownerForCapture(late)).toThrow(/verify your account/i);
  // Verified again as the same account, it is good.
  await refreshOfflineOwner();
  expect(ownerForCapture(late).userId).toBe("alice");
});
