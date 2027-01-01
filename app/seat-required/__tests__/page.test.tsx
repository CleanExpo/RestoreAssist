// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const signOutAndConfirm = vi.hoisted(() => vi.fn());
vi.mock("@/lib/oauth-native", () => ({ signOutAndConfirm }));
vi.mock("next-auth/react", () => ({ useSession: () => ({ update: vi.fn() }) }));

import SeatRequiredPage from "../page";

const DRAFT = "ra-interview-unsaved:u1:s1";
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
  window.localStorage.clear();
});

it("keeps what was typed until they are signed out", async () => {
  const assign = vi.fn();
  vi.stubGlobal("location", { ...window.location, assign });
  window.sessionStorage.setItem(DRAFT, "{}");
  let fail = (_: Error) => {};
  signOutAndConfirm.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
  render(<SeatRequiredPage />);
  const leave = () => fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  leave();
  expect(window.sessionStorage.getItem(DRAFT)).toBe("{}");
  await act(async () => fail(new Error("offline")));
  expect(screen.getByRole("alert")).toHaveTextContent("You are still signed in");
  expect(window.sessionStorage.getItem(DRAFT)).toBe("{}");
  expect(window.localStorage).toHaveLength(0);
  expect(assign).not.toHaveBeenCalled();

  signOutAndConfirm.mockResolvedValueOnce(undefined);
  await act(async () => leave());
  expect(window.sessionStorage.getItem(DRAFT)).toBeNull();
  expect(assign).toHaveBeenCalledWith("/login");
});
