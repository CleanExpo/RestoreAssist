// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { signIn, signOut, useSession } from "next-auth/react";
import SessionProvider from "@/components/providers/SessionProvider";

// RA-9325: the REAL next-auth client runs here on purpose. Every other test mocks
// useSession, which is why nobody saw that a failed question reads as "signed out".

const EXPIRES = "2099-01-01T00:00:00.000Z";
const alice = { user: { id: "alice", name: "Alice" }, expires: EXPIRES };
const bob = { user: { id: "bob", name: "Bob" }, expires: EXPIRES };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const noSignal = () => Promise.reject(new TypeError("Failed to fetch"));
const later = () => {
  let answer!: (r: Response) => void;
  const reply = new Promise<Response>((resolve) => (answer = resolve));
  return { reply: () => reply, answer };
};

let server: () => Response | Promise<Response>;
let updated: () => Response | Promise<Response>;
const timesAsked = () =>
  vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/session")).length;

/** Stands in for the dashboard: the page exists only while someone is signed in. */
function Page() {
  const { data, status, update } = useSession();
  if (status === "unauthenticated") return <p>{status}</p>;
  return (
    <>
      <p>signed in as {data?.user?.id} {data?.user?.name}</p>
      <input aria-label="notes" />
      <button onClick={() => void update()}>update</button>
    </>
  );
}

const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 20)));
async function comeBack() {
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
  await settle();
}
async function online() {
  act(() => void window.dispatchEvent(new Event("online")));
  await settle();
}
async function openPageAndType() {
  render(<SessionProvider><Page /></SessionProvider>);
  await screen.findByText(/signed in as alice/);
  fireEvent.change(screen.getByLabelText("notes"), { target: { value: "wall is 45%" } });
}
const expectKept = () => {
  expect(screen.getByLabelText("notes")).toHaveValue("wall is 45%");
  expect(screen.getByText(/signed in as alice/)).toBeInTheDocument();
};
const expectSignedOut = () => expect(screen.getByText("unauthenticated")).toBeInTheDocument();

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  server = () => json(alice);
  updated = () => json(alice);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    // next-auth reports its own failures to /_log; that is not under test.
    if (path.endsWith("/_log")) return json({});
    if (path.endsWith("/csrf")) return json({ csrfToken: "token" });
    if (path.endsWith("/providers")) return json({ credentials: { type: "credentials" } });
    if (path.includes("/callback/credentials")) return json({ url: "http://localhost/dashboard" });
    if (path.endsWith("/signout")) return json({ url: "http://localhost/login" });
    if (path.endsWith("/session") && init?.method === "POST") return updated();
    return server();
  }));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  ["the connection fails", noSignal],
  ["the service worker answers for the network", () => json({ error: "offline", shouldQueue: true }, 503)],
  ["the server has a fault", () => json({ message: "error" }, 500)],
  ["a Wi-Fi login page answers instead", () => new Response("<html>Log in</html>", { status: 200 })],
])("keeps the open form when %s", async (_name, reply) => {
  await openPageAndType();
  server = reply;
  await comeBack();
  await comeBack();
  expectKept();
});

it("signs out when the server says nobody is signed in", async () => {
  await openPageAndType();
  server = () => json({});
  await comeBack();
  expectSignedOut();
});

it.each([["nobody", {}], ["a session that has ended", { expires: EXPIRES }]])(
  "once signal returns, asks again and believes %s",
  async (_name, body) => {
    await openPageAndType();
    server = noSignal;
    await comeBack();
    server = () => json(body);
    await online();
    expectSignedOut();
  },
);

it("keeps the form when signal returns and the same person is named, and then stops asking", async () => {
  await openPageAndType();
  server = noSignal;
  await comeBack();
  server = () => json({ ...alice, expires: "2099-02-02T00:00:00.000Z" });
  await online();
  expectKept();
  const asked = timesAsked();
  await online();
  expect(timesAsked()).toBe(asked);
});

it("asks again by itself while there is no answer", async () => {
  await openPageAndType();
  server = noSignal;
  const timers = vi.spyOn(globalThis, "setTimeout");
  await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
  await waitFor(() => expect(timers.mock.calls.some(([, ms]) => ms === 30_000)).toBe(true));
  const again = timers.mock.calls.find(([, ms]) => ms === 30_000)![0] as () => void;
  server = () => json({});
  act(again);
  await settle();
  expectSignedOut();
});

it("shows another person as soon as the server names them, and new details for the same one", async () => {
  await openPageAndType();
  server = () => json({ ...alice, user: { ...alice.user, name: "Alice B" } });
  await comeBack();
  expect(screen.getByText("signed in as alice Alice B")).toBeInTheDocument();
  expect(screen.getByLabelText("notes")).toHaveValue("wall is 45%");
  server = () => json(bob);
  await comeBack();
  expect(screen.getByText(/signed in as bob/)).toBeInTheDocument();
});

it("after 12 hours with no answer, coming back signs out as before", async () => {
  await openPageAndType();
  server = noSignal;
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 11 * 3_600_000);
  await comeBack();
  expectKept();
  clock.mockReturnValue(now + 13 * 3_600_000);
  await online(); // the page was in front the whole time
  expectKept();
  await comeBack();
  expectSignedOut();
});

it("an answer from before a sign-in or a sign-out does not undo it", async () => {
  await openPageAndType();
  const slow = later();
  server = slow.reply;
  await comeBack();
  server = () => json(bob);
  await act(async () => void (await signIn("credentials", { redirect: false })));
  await waitFor(() => expect(screen.getByText(/signed in as bob/)).toBeInTheDocument());
  slow.answer(json(alice));
  await settle();
  expect(screen.getByText(/signed in as bob/)).toBeInTheDocument();

  const slower = later();
  server = slower.reply;
  await comeBack();
  server = () => json({});
  await act(async () => void (await signOut({ redirect: false })));
  await waitFor(expectSignedOut);
  slower.answer(json(bob));
  await settle();
  expectSignedOut();
});

it("of two questions still out, the later one decides", async () => {
  await openPageAndType();
  const slow = later();
  server = slow.reply;
  await comeBack();
  server = () => json(bob);
  await comeBack();
  slow.answer(json({}));
  await settle();
  expect(screen.getByText(/signed in as bob/)).toBeInTheDocument();
});

it("after our own newer answer, next-auth's sign-in and update still count", async () => {
  await openPageAndType();
  server = () => json({});
  await comeBack();
  expectSignedOut();
  server = () => json(bob);
  await act(async () => void (await signIn("credentials", { redirect: false })));
  await waitFor(() => expect(screen.getByText(/signed in as bob/)).toBeInTheDocument());
  updated = () => json({ ...bob, user: { ...bob.user, name: "Robert" } });
  fireEvent.click(screen.getByText("update"));
  await waitFor(() => expect(screen.getByText("signed in as bob Robert")).toBeInTheDocument());
});
