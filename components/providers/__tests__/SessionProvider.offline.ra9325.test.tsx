// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSession } from "next-auth/react";
import SessionProvider from "@/components/providers/SessionProvider";

// RA-9325: the REAL next-auth client runs here on purpose. Every other test mocks
// useSession, which is why nobody saw that a failed question reads as "signed out".

const alice = { user: { id: "alice", name: "Alice" }, expires: "2099-01-01T00:00:00.000Z" };
const bob = { user: { id: "bob", name: "Bob" }, expires: "2099-01-01T00:00:00.000Z" };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let server: () => Response | Promise<Response>;
const noSignal = () => Promise.reject(new TypeError("Failed to fetch"));

/** Stands in for the dashboard: the page exists only while someone is signed in. */
function Page() {
  const { data, status } = useSession();
  if (status !== "authenticated") return <p>{status}</p>;
  return (
    <>
      <p>signed in as {data.user?.id ?? "nobody"}</p>
      <input aria-label="notes" />
    </>
  );
}

const nextTick = () => act(() => new Promise<void>((r) => setTimeout(r, 20)));

// next-auth only asks again when a whole second has passed since it last did.
let clock = Date.now();
async function switchAppsAndBack() {
  clock += 5_000;
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
  await nextTick();
}

async function openPageAndType() {
  render(<SessionProvider><Page /></SessionProvider>);
  fireEvent.change(await screen.findByLabelText("notes"), { target: { value: "wall is 45%" } });
}

beforeEach(() => {
  clock = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  vi.spyOn(console, "error").mockImplementation(() => {});
  server = () => json(alice);
  // next-auth reports its own failures to /_log; that is not under test.
  vi.stubGlobal("fetch", vi.fn(async (url: string) => (String(url).endsWith("/_log") ? json({}) : server())));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("SessionProvider with no signal (RA-9325)", () => {
  it.each([
    ["the connection fails", noSignal],
    ["the service worker answers for the network", () => json({ error: "offline", shouldQueue: true }, 503)],
    ["the server has a fault", () => json({ message: "error" }, 500)],
    ["a Wi-Fi login page answers instead", () => new Response("<html>Log in</html>", { status: 200 })],
  ])("keeps the open form when %s", async (_name, reply) => {
    await openPageAndType();
    server = reply;
    await switchAppsAndBack();
    await switchAppsAndBack();
    expect(screen.getByLabelText("notes")).toHaveValue("wall is 45%");
    expect(screen.getByText("signed in as alice")).toBeInTheDocument();
  });

  it("signs out when the server says nobody is signed in", async () => {
    await openPageAndType();
    server = () => json({});
    await switchAppsAndBack();
    await waitFor(() => expect(screen.getByText("unauthenticated")).toBeInTheDocument());
  });

  it("signs out once signal returns, if the session ended meanwhile", async () => {
    await openPageAndType();
    server = noSignal;
    await switchAppsAndBack();
    server = () => json({ expires: alice.expires });
    act(() => void window.dispatchEvent(new Event("online")));
    await waitFor(() => expect(screen.getByText("unauthenticated")).toBeInTheDocument());
  });

  it("hands back to next-auth once signal returns, keeping the form", async () => {
    await openPageAndType();
    server = noSignal;
    await switchAppsAndBack();
    server = () => json(alice);
    act(() => void window.dispatchEvent(new Event("online")));
    await nextTick();
    expect(screen.getByLabelText("notes")).toHaveValue("wall is 45%");
    // Only a live next-auth session follows a later focus check to a new account.
    server = () => json(bob);
    await switchAppsAndBack();
    await waitFor(() => expect(screen.getByText("signed in as bob")).toBeInTheDocument());
  });

  it("asks again by itself when the phone never says it is back online", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    await openPageAndType();
    server = noSignal;
    await switchAppsAndBack();
    server = () => json({});
    act(() => void vi.advanceTimersByTime(30_000));
    await nextTick();
    expect(screen.getByText("unauthenticated")).toBeInTheDocument();
  });

  it("does not sign anyone in who never was", async () => {
    server = noSignal;
    render(<SessionProvider><Page /></SessionProvider>);
    await waitFor(() => expect(screen.getByText("unauthenticated")).toBeInTheDocument());
  });
});
