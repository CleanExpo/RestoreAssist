// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import GlobalSearch from "../GlobalSearch";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

const fetchMock = vi.fn();
const answer = (title: string) => ({
  ok: true,
  json: async () => ({
    results: {
      reports: [],
      clients: [{ id: title, type: "client", title, url: `/c/${title}`, rank: 1 }],
      inspections: [],
    },
  }),
});
const type = (value: string) =>
  fireEvent.change(screen.getByPlaceholderText(/Search reports/), { target: { value } });
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(300); });

beforeEach(() => {
  vi.useFakeTimers();
  push.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  render(<GlobalSearch open />);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("sends one request for a burst of typing", async () => {
  fetchMock.mockResolvedValue(answer("Smith"));
  type("Sm"); type("Smi"); type("Smith");
  await settle();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0][0]).toContain("q=Smith");
  expect(screen.getByText("Smith")).toBeTruthy();
});

it("cannot open the previous result while a new search is pending", async () => {
  fetchMock.mockResolvedValue(answer("Smith"));
  type("Smith");
  await settle();
  type("Jones");
  expect(screen.queryByText("Smith")).toBeNull();
  fireEvent.keyDown(screen.getByPlaceholderText(/Search reports/), { key: "Enter" });
  expect(push).not.toHaveBeenCalled();
});

it("says a failed search failed, not that nothing was found", async () => {
  fetchMock.mockResolvedValue({ ok: false });
  type("Smith");
  await settle();
  expect(screen.getByRole("alert").textContent).toContain("Search didn't work");
  expect(screen.queryByText(/No results found/)).toBeNull();
});

it("starts blank after being closed with the keyboard shortcut", async () => {
  fetchMock.mockResolvedValue(answer("Smith"));
  type("Smith");
  await settle();
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  expect(screen.queryByText("Smith")).toBeNull();
  expect((screen.getByPlaceholderText(/Search reports/) as HTMLInputElement).value).toBe("");
});
