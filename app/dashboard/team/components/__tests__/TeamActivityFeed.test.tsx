// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import TeamActivityFeed from "../TeamActivityFeed";

/** How many events there are, oldest last. */
let there = 31;
let broken = false;
const event = (n: number) => ({
  id: `e${n}`, type: "report_created", actorId: "tech", actorName: "Tess", actorEmail: "t@example.com", actorRole: "USER",
  description: `created report ${n}`, timestamp: "2026-12-20T00:00:00.000Z",
});

beforeEach(() => {
  there = 31;
  broken = false;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    if (broken) return new Response("{}", { status: 500 });
    const after = new URL(input, "http://localhost").searchParams.get("cursor");
    // Counted down from the newest, so a place keeps its meaning when one is added.
    const top = after ? Number(after) - 1 : there;
    const activities = Array.from({ length: Math.min(25, top) }, (_, i) => event(top - i));
    const remaining = top - activities.length;
    return new Response(JSON.stringify({
      activities, total: there, remaining, nextCursor: remaining ? String(top - 24) : null, members: [],
    }));
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("counts the events it lists, not one that came since", async () => {
  render(<TeamActivityFeed />);
  expect(await screen.findByText("31 events")).toBeInTheDocument();
  there = 32;
  fireEvent.click(screen.getByRole("button", { name: "Load more activity" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Load more activity" })).not.toBeInTheDocument());
  expect(screen.getAllByText(/^created report/)).toHaveLength(31);
  expect(screen.getByText("31 events")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(await screen.findByText("32 events")).toBeInTheDocument();
});

it("gives no count for a choice it couldn't load", async () => {
  render(<TeamActivityFeed />);
  await screen.findByText("31 events");
  broken = true;
  fireEvent.click(screen.getByRole("button", { name: /Filters/ }));
  fireEvent.change(screen.getByText("Role").parentElement!.querySelector("select")!, { target: { value: "MANAGER" } });
  expect(await screen.findByText("Failed to load activity")).toBeInTheDocument();
  expect(screen.queryByText(/\d+ events/)).not.toBeInTheDocument();
});

it("keeps the count when only the next page couldn't be loaded", async () => {
  render(<TeamActivityFeed />);
  await screen.findByText("31 events");
  broken = true;
  fireEvent.click(screen.getByRole("button", { name: "Load more activity" }));
  expect(await screen.findByText("Failed to load activity")).toBeInTheDocument();
  expect(screen.getByText("31 events")).toBeInTheDocument();
});
