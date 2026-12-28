// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signIn, useSession } from "next-auth/react";
import SessionProvider from "@/components/providers/SessionProvider";
import {
  endOfflineSession,
  getOfflineOwner,
  refreshOfflineOwner,
  setOfflineSession,
} from "@/lib/offline/account-boundary";
import { signOutAndConfirm } from "@/lib/oauth-native";

// RA-9325: the REAL next-auth client runs here on purpose. Every other test mocks
// useSession, which is why nobody saw that a failed question reads as "signed out".

const alice = { user: { id: "alice", name: "Alice" }, expires: "2099-01-01T00:00:00.000Z" };
const bob = { user: { id: "bob", name: "Bob" }, expires: "2099-01-01T00:00:00.000Z" };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let server: () => Response | Promise<Response>;
let offlineContext: () => Response | Promise<Response>;
let updated: () => Response | Promise<Response>;
const ownerOf = (userId: string) => ({ userId, organizationId: null, workspaceId: null, workspaceOwnerId: null });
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

async function switchAppsAndBack() {
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
  await nextTick();
}

async function openPageAndType() {
  render(<SessionProvider><Page /></SessionProvider>);
  fireEvent.change(await screen.findByLabelText("notes"), { target: { value: "wall is 45%" } });
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  server = () => json(alice);
  offlineContext = () => json({ owner: ownerOf("alice") });
  updated = () => json(alice);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    // next-auth reports its own failures to /_log; that is not under test.
    if (path.endsWith("/_log")) return json({});
    if (path.endsWith("/csrf")) return json({ csrfToken: "token" });
    if (path.endsWith("/providers")) return json({ credentials: { type: "credentials" } });
    if (path.includes("/callback/credentials")) return json({ url: "http://localhost/dashboard" });
    if (path.endsWith("/signout")) return json({ url: "http://localhost/login" });
    if (path.endsWith("/offline-context")) return offlineContext();
    if (path.endsWith("/session") && init?.method === "POST") return updated();
    return server();
  }));
});
afterEach(() => {
  cleanup();
  endOfflineSession();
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

  it("asks again as soon as the phone says it is online, keeping the form", async () => {
    await openPageAndType();
    server = noSignal;
    await switchAppsAndBack();
    server = () => json(alice);
    vi.mocked(fetch).mockClear();
    act(() => void window.dispatchEvent(new Event("online")));
    expect(fetch).toHaveBeenCalledTimes(1);
    await nextTick();
    expect(screen.getByLabelText("notes")).toHaveValue("wall is 45%");
    // Answered, so being online again is no longer a reason to ask.
    act(() => void window.dispatchEvent(new Event("online")));
    expect(fetch).toHaveBeenCalledTimes(1);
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

  it("keeps the form when JSON arrives that this route never sends", async () => {
    await openPageAndType();
    server = () => json({ login: "https://wifi.example" });
    await switchAppsAndBack();
    expect(screen.getByLabelText("notes")).toHaveValue("wall is 45%");
  });

  it("finds the account by itself after opening with no signal", async () => {
    server = noSignal;
    render(<SessionProvider><Page /></SessionProvider>);
    await waitFor(() => expect(screen.getByText("unauthenticated")).toBeInTheDocument());
    server = () => json(alice);
    act(() => void window.dispatchEvent(new Event("online")));
    expect(await screen.findByText("signed in as alice")).toBeInTheDocument();
  });
});

describe("SessionProvider never keeps an account that has gone (RA-9325)", () => {
  /** Another tab's message, as next-auth posts it. */
  const otherTab = (trigger: string) =>
    act(() => void window.dispatchEvent(new StorageEvent("storage", {
      key: "nextauth.message",
      newValue: JSON.stringify({ event: "session", data: { trigger }, timestamp: 1 }),
    })));

  it("believes one answer that nobody is signed in, and asks no second question", async () => {
    await openPageAndType();
    let asked = 0;
    server = () => (asked++ === 0 ? json({}) : Promise.reject(new TypeError("Failed to fetch")));
    await switchAppsAndBack();
    expect(screen.getByText("unauthenticated")).toBeInTheDocument();
    expect(asked).toBe(1);
  });

  it("never treats a reply without a user as signed in", async () => {
    server = () => json({ expires: alice.expires });
    render(<SessionProvider><Page /></SessionProvider>);
    await waitFor(() => expect(screen.getByText("unauthenticated")).toBeInTheDocument());
  });

  it("hides the account when another tab signs out, even with no signal", async () => {
    await openPageAndType();
    server = noSignal;
    otherTab("signout");
    expect(screen.getByText("unauthenticated")).toBeInTheDocument();
    await nextTick();
    expect(screen.getByText("unauthenticated")).toBeInTheDocument();
  });

  it("drops an answer that was asked for before the sign-out", async () => {
    await openPageAndType();
    let answerLate!: (response: Response) => void;
    server = () => new Promise<Response>((resolve) => (answerLate = resolve));
    await switchAppsAndBack();
    const late = answerLate;
    // The next question gets no answer, so only the old one could bring them back.
    server = noSignal;
    otherTab("signout");
    await act(async () => late(json(alice)));
    await nextTick();
    expect(screen.getByText("unauthenticated")).toBeInTheDocument();
  });

  it("asks once more when a reason to ask arrives during a check", async () => {
    await openPageAndType();
    let answerLate!: (response: Response) => void;
    server = () => new Promise<Response>((resolve) => (answerLate = resolve));
    await switchAppsAndBack();
    server = () => json(bob);
    await switchAppsAndBack();
    await act(async () => answerLate(json(alice)));
    expect(await screen.findByText("signed in as bob")).toBeInTheDocument();
  });

  it("takes on the user the server names, with what it says about them", async () => {
    await openPageAndType();
    server = noSignal;
    await switchAppsAndBack();
    server = () => json(bob);
    act(() => void window.dispatchEvent(new Event("online")));
    expect(await screen.findByText("signed in as bob")).toBeInTheDocument();
  });

  it.each([
    ["names somebody else", () => json({ owner: ownerOf("bob") })],
    ["answers 401", () => json({ owner: null }, 401)],
  ])("hides the account when the offline check %s and nothing more is heard", async (_name, reply) => {
    await openPageAndType();
    server = noSignal;
    offlineContext = reply;
    setOfflineSession("alice");
    await act(async () => void (await refreshOfflineOwner()));
    await waitFor(() => expect(screen.getByText("unauthenticated")).toBeInTheDocument());
  });

  it("keeps the account after a 401 the session check doesn't agree with", async () => {
    await openPageAndType();
    offlineContext = () => json({ owner: null }, 401);
    setOfflineSession("alice");
    await act(async () => void (await refreshOfflineOwner()));
    await nextTick();
    expect(screen.getByLabelText("notes")).toHaveValue("wall is 45%");
  });

  it("keeps saving here while the server has a fault", async () => {
    await openPageAndType();
    setOfflineSession("alice");
    await refreshOfflineOwner();
    offlineContext = () => json({ error: "down" }, 503);
    await refreshOfflineOwner();
    expect(getOfflineOwner()?.userId).toBe("alice");
  });

  it("a confirmed sign-out leaves nobody for a new offline capture to belong to", async () => {
    await openPageAndType();
    server = () => json({});
    await act(() => signOutAndConfirm());
    expect(screen.getByText("unauthenticated")).toBeInTheDocument();
    expect(getOfflineOwner()).toBeNull();
  });

  it("a sign-out the server didn't carry out changes nothing on screen", async () => {
    await openPageAndType();
    await act(async () => {
      await expect(signOutAndConfirm()).rejects.toThrow("did not complete");
    });
    expect(screen.getByText("signed in as alice")).toBeInTheDocument();
  });

  it("follows a sign-in on this page without a reload", async () => {
    server = () => json({});
    render(<SessionProvider><Page /></SessionProvider>);
    await waitFor(() => expect(screen.getByText("unauthenticated")).toBeInTheDocument());
    server = () => json(bob);
    await act(async () => void (await signIn("credentials", { redirect: false })));
    expect(await screen.findByText("signed in as bob")).toBeInTheDocument();
  });
});

describe("useSession().update (RA-9325)", () => {
  let update: ReturnType<typeof useSession>["update"];
  function Updater() {
    const session = useSession();
    update = session.update;
    return <p>{session.data?.user.organizationId ?? "no business"}</p>;
  }
  const inBusiness = { ...alice, user: { ...alice.user, organizationId: "org-2" } };

  it("sends the change and shows what the server saved", async () => {
    render(<SessionProvider><Updater /></SessionProvider>);
    await nextTick();
    updated = () => json(inBusiness);
    await act(async () => void (await update({ organizationId: "org-2" })));
    expect(screen.getByText("org-2")).toBeInTheDocument();
    const post = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({
      csrfToken: "token",
      data: { organizationId: "org-2" },
    });
  });

  it("asks who is signed in when the page doesn't know yet, instead of doing nothing", async () => {
    server = noSignal;
    render(<SessionProvider><Updater /></SessionProvider>);
    await nextTick();
    server = () => json(inBusiness);
    await act(async () => void (await update()));
    expect(screen.getByText("org-2")).toBeInTheDocument();
  });

  it("keeps the account when the update gets no answer", async () => {
    server = () => json(inBusiness);
    render(<SessionProvider><Updater /></SessionProvider>);
    expect(await screen.findByText("org-2")).toBeInTheDocument();
    updated = noSignal;
    let result: unknown;
    await act(async () => void (result = await update()));
    expect(result).toBeNull();
    expect(screen.getByText("org-2")).toBeInTheDocument();
  });
});
