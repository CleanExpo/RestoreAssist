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
import { installFakeIndexedDB } from "@/lib/__tests__/helpers/fake-indexeddb";
import { signOutAndConfirm } from "@/lib/oauth-native";
import { OFFLINE_CONTEXT_EVENT, resolveOfflineActor } from "@/lib/offline/account-boundary";
import { loadDeviceIdentity, rememberDeviceIdentity } from "@/lib/offline/device-identity";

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
const timesAsked = () =>
  vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/session")).length;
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

let uninstallDb: () => void;
beforeEach(() => {
  uninstallDb = installFakeIndexedDB();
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
  uninstallDb();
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
    expect(timesAsked()).toBe(1);
    await nextTick();
    expect(screen.getByLabelText("notes")).toHaveValue("wall is 45%");
    // Answered, so being online again is no longer a reason to ask.
    act(() => void window.dispatchEvent(new Event("online")));
    expect(timesAsked()).toBe(1);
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
    await nextTick();
    expect(screen.getByText("unauthenticated")).toBeInTheDocument();
  });

  it("keeps the form when another tab's sign-out was refused", async () => {
    await openPageAndType();
    otherTab("signout");
    await nextTick();
    expect(screen.getByLabelText("notes")).toHaveValue("wall is 45%");
  });

  it("takes the last person's page away when somebody else signs in and the check fails", async () => {
    await openPageAndType();
    // next-auth's own client hears about Bob; our own question gets no answer.
    let asked = 0;
    server = () => (asked++ === 0 ? json(bob) : noSignal());
    await act(async () => void (await signIn("credentials", { redirect: false })));
    await nextTick();
    expect(screen.queryByText("signed in as alice")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("notes")).not.toBeInTheDocument();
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

  it.each([
    ["is asked to slow down", () => json({ message: "Too many requests" }, 429)],
    ["gets a reply without an owner", () => json({ message: "hello" })],
  ])("keeps saving here when the offline check %s", async (_name, reply) => {
    await openPageAndType();
    setOfflineSession("alice");
    await refreshOfflineOwner();
    offlineContext = reply;
    await refreshOfflineOwner();
    expect(getOfflineOwner()?.userId).toBe("alice");
  });

  it("keeps saving here while the server can't look up the business", async () => {
    const inBusiness = { ...alice, user: { ...alice.user, organizationId: "org-1", organizationScopeVerified: true } };
    server = () => json(inBusiness);
    await openPageAndType();
    setOfflineSession("alice");
    await refreshOfflineOwner();
    offlineContext = () => json({ error: "down" }, 503);
    server = () => json({ ...inBusiness, user: { ...inBusiness.user, organizationScopeVerified: false } });
    await switchAppsAndBack();
    expect(getOfflineOwner()?.userId).toBe("alice");
  });

  it("a confirmed sign-out leaves nobody for a new offline capture to belong to", async () => {
    await openPageAndType();
    setOfflineSession("alice");
    await refreshOfflineOwner();
    // The device copy must be there first, or its removal proves nothing.
    await waitFor(async () => expect((await loadDeviceIdentity())?.owner.userId).toBe("alice"));
    server = () => json({});
    await act(() => signOutAndConfirm());
    expect(screen.getByText("unauthenticated")).toBeInTheDocument();
    expect(getOfflineOwner()).toBeNull();
    expect(await resolveOfflineActor()).toBeNull();
    expect(await loadDeviceIdentity()).toBeNull();
  });

  it("tells the offline page to look again when the device's last account has gone", async () => {
    // Opened with no signal: nobody on screen, but the device remembers Alice.
    server = noSignal;
    await rememberDeviceIdentity(ownerOf("alice"));
    render(<SessionProvider><Page /></SessionProvider>);
    await nextTick();
    const lookedAgain = vi.fn(async () => resolveOfflineActor());
    window.addEventListener(OFFLINE_CONTEXT_EVENT, lookedAgain);
    try {
      server = () => json({});
      act(() => void window.dispatchEvent(new Event("online")));
      await waitFor(() => expect(lookedAgain).toHaveBeenCalled());
      expect(await lookedAgain.mock.results.at(-1)?.value).toBeNull();
    } finally {
      window.removeEventListener(OFFLINE_CONTEXT_EVENT, lookedAgain);
    }
  });

  it("doesn't call a session that only expired in the app a sign-out", async () => {
    await openPageAndType();
    server = () => json({ expires: alice.expires });
    await act(async () => {
      await expect(signOutAndConfirm()).rejects.toThrow("Could not confirm");
    });
    expect(screen.getByText("unauthenticated")).toBeInTheDocument();
  });

  it("a sign-out the server didn't carry out changes nothing on screen", async () => {
    await openPageAndType();
    await act(async () => {
      await expect(signOutAndConfirm()).rejects.toThrow("did not complete");
    });
    expect(screen.getByLabelText("notes")).toHaveValue("wall is 45%");
    await waitFor(() => expect(getOfflineOwner()?.userId).toBe("alice"));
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

describe("one reader of who is signed in (RA-9325)", () => {
  const otherTabAsks = () =>
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", {
        key: "nextauth.message",
        newValue: JSON.stringify({ event: "session", data: { trigger: "getSession" }, timestamp: 1 }),
      }));
    });

  it("another tab's message is asked about once, so no second answer can arrive late", async () => {
    await openPageAndType();
    vi.mocked(fetch).mockClear();
    otherTabAsks();
    await nextTick();
    expect(timesAsked()).toBe(1);
  });

  it("an empty answer to that one question signs them out", async () => {
    await openPageAndType();
    server = () => json({});
    otherTabAsks();
    expect(await screen.findByText("unauthenticated")).toBeInTheDocument();
  });

  it("two checks that disagree don't ask each other for ever", async () => {
    await openPageAndType();
    offlineContext = async () => {
      await new Promise((r) => setTimeout(r, 5));
      return json({ owner: null }, 401);
    };
    vi.mocked(fetch).mockClear();
    setOfflineSession("alice");
    await act(async () => void (await refreshOfflineOwner()));
    for (let i = 0; i < 10; i++) await nextTick();
    expect(timesAsked()).toBeLessThanOrEqual(3);
    expect(screen.getByLabelText("notes")).toHaveValue("wall is 45%");
  });

  it("an answer that arrives after the page has gone touches nobody", async () => {
    let answerLate!: (response: Response) => void;
    server = () => new Promise<Response>((resolve) => (answerLate = resolve));
    const view = render(<SessionProvider><Page /></SessionProvider>);
    await nextTick();
    view.unmount();
    offlineContext = () => json({ owner: ownerOf("bob") });
    setOfflineSession("bob");
    await refreshOfflineOwner();
    await act(async () => answerLate(json({})));
    await nextTick();
    expect(getOfflineOwner()?.userId).toBe("bob");
    expect((await loadDeviceIdentity())?.owner.userId).toBe("bob");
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

  it.each([
    ["nobody", () => json({}), "no business"],
    ["somebody else", () => json(bob), "bob"],
  ])("a late update can't bring the account back after the server named %s", async (_name, reply, shown) => {
    function Who() {
      const session = useSession();
      update = session.update;
      return <p>{session.data?.user.id ?? "no business"}</p>;
    }
    render(<SessionProvider><Who /></SessionProvider>);
    expect(await screen.findByText("alice")).toBeInTheDocument();
    let answerLate!: (response: Response) => void;
    updated = () => new Promise<Response>((resolve) => (answerLate = resolve));
    let pending!: Promise<unknown>;
    act(() => void (pending = update()));
    await nextTick();
    server = reply;
    await switchAppsAndBack();
    expect(screen.getByText(shown)).toBeInTheDocument();
    // Nothing more is heard, so only the late reply could bring Alice back.
    server = noSignal;
    await act(async () => {
      answerLate(json(alice));
      await pending;
    });
    await nextTick();
    expect(screen.queryByText("alice")).not.toBeInTheDocument();
  });
});
