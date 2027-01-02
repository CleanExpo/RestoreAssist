// @vitest-environment jsdom
/** With the real next-auth: opened with no signal, then the signal comes back. */
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { SessionProvider, useSession } from "next-auth/react";
import { afterEach, expect, it, vi } from "vitest";
import { readSessionAgain } from "@/lib/offline/read-session-again";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const Who = () => {
  const { data, status } = useSession();
  return <p>{data?.user?.name ?? status}</p>;
};

it("finds the sign-in that could not be read at the start", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  let signal = false;
  vi.stubGlobal("fetch", vi.fn(async () => signal
    ? new Response(JSON.stringify({ user: { name: "Pat" }, expires: "2099-01-01T00:00:00Z" }))
    : new Response("{}", { status: 503 })));
  render(<SessionProvider><Who /></SessionProvider>);
  expect(await screen.findByText("unauthenticated")).toBeInTheDocument();
  signal = true;
  await act(async () => { readSessionAgain(); });
  expect(await screen.findByText("Pat")).toBeInTheDocument();
});
