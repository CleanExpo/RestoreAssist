// @vitest-environment jsdom
// RA-9192: "Load more" pressed just after the search changed, with the real
// useFetch. The old search's next page must never join the new search's rows.
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { id: "u-1", role: "MANAGER" } }, status: "authenticated" }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

import InspectionsPage from "@/app/dashboard/inspections/page";

const row = (id: string) => ({
  id, inspectionNumber: id, propertyAddress: "1 Test St", propertyPostcode: "4000",
  technicianName: null, technicianId: null, status: "DRAFT", inspectionDate: null,
  createdAt: "2026-10-01T00:00:00Z", submittedAt: null, processedAt: null,
  moistureReadings: [], affectedAreas: [], environmentalData: null, classifications: [], photos: [],
});

/** Every request waits here until the test answers it, even once aborted. */
let pending: Array<{ url: string; answer: (body: unknown) => void }> = [];
const answer = (match: string, ids: string[], nextCursor: string | null) =>
  act(async () => {
    const at = pending.findIndex((p) => p.url.includes(match));
    if (at < 0) throw new Error(`no request for ${match}: ${pending.map((p) => p.url)}`);
    pending.splice(at, 1)[0].answer({ inspections: ids.map(row), nextCursor });
  });
const type = (value: string) =>
  fireEvent.change(screen.getByLabelText("Search inspections"), { target: { value } });
const settle = () => act(() => vi.advanceTimersByTime(300));
const shown = () => screen.queryAllByText(/^(OLD|NEW)-\d$/).map((el) => el.textContent);

beforeEach(() => {
  pending = [];
  vi.useFakeTimers();
  vi.stubGlobal("fetch", (url: string) =>
    new Promise((resolve) => {
      pending.push({ url, answer: (body) => resolve({ ok: true, json: async () => body }) });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(["before", "after"])(
  "drops the old search's next page when it arrives %s the new search starts",
  async (when) => {
    render(<InspectionsPage />);
    type("OLD");
    settle();
    await answer("search=OLD", ["OLD-1"], "OLD-1");
    expect(shown()).toEqual(["OLD-1"]);

    type("NEW");
    fireEvent.click(screen.getByText("Load more")); // still the old search's cursor
    if (when === "before") await answer("cursor=OLD-1", ["OLD-2"], "OLD-2");
    expect(shown()).toEqual([]);
    settle();
    expect(screen.queryByText("Load more")).toBeNull(); // no cursor to follow yet
    if (when === "after") await answer("cursor=OLD-1", ["OLD-2"], "OLD-2");
    await answer("search=NEW", ["NEW-1"], "NEW-1");
    expect(shown()).toEqual(["NEW-1"]);

    fireEvent.click(screen.getByText("Load more"));
    expect(pending.at(-1)!.url).toBe("/api/inspections?search=NEW&limit=100&cursor=NEW-1");
    await answer("cursor=NEW-1", ["NEW-2"], null);
    expect(shown()).toEqual(["NEW-1", "NEW-2"]);
  },
);
