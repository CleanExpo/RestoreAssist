// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  userId: "owner_1",
  role: "ADMIN",
  iosShell: false as boolean | null,
  params: new URLSearchParams(),
}));

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: { user: { id: state.userId, role: state.role } },
    status: "authenticated",
  }),
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => state.params,
}));
vi.mock("react-hot-toast", () => ({
  default: { error: vi.fn(), success: vi.fn() },
}));
vi.mock("../components/TeamActivityFeed", () => ({ default: () => null }));
vi.mock("@/components/capacitor/ShellPlatformProvider", () => ({
  useServerIosShell: () => state.iosShell,
}));

import TeamPage from "../page";
import { SeatLimitPanel } from "../components/SeatLimitPanel";
import { AccountScope } from "@/components/addons/account-scope";
import { readInviteDraft, saveInviteDraft } from "@/lib/team/invite-draft";
import {
  OWNER_VIEWER,
  STAFF_VIEWER,
  withServerVerdicts,
} from "@/components/addons/__tests__/server-verdicts";
import { ADDON_PRICE_TERMS, addonTermsLine } from "@/components/addons/AddonCardDeck";

// RA-8667: the seat panel shows its offer from the server's verdict for the
// technician seat pack, worked out by the real judge for each viewer.
const SEAT_PACK = {
  sku: "TECHNICIAN_SEATS",
  name: "Field Technician Seat",
  description: "One more field technician.",
  amount: 11,
  currency: "AUD",
  interval: "month" as const,
  perSeat: true,
};
const seatCatalog = (viewer: typeof OWNER_VIEWER) =>
  withServerVerdicts({ addons: [SEAT_PACK], owned: [] as string[] }, viewer);

const SEAT_402 = {
  ok: false,
  status: 402,
  json: async () => ({
    error: { code: "PAYMENT_REQUIRED", message: "all seats in use" },
  }),
};
const json = (status: number, body: unknown) => ({
  ok: status < 400,
  status,
  json: async () => body,
});

type Handler = (url: string, init?: RequestInit) => unknown;
function stubFetch(handlers: Record<string, Handler>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url === "/api/team/members" && !handlers[url])
        return json(200, { members: [], seatOrder: { held: 0, used: 0, buy: 1, buyForInvite: 1 } });
      if (url === "/api/team/invites" && init?.method !== "POST")
        return json(200, { invites: [] });
      // The server judges the owner as billing owner and a manager as staff.
      if (url === "/api/addons/catalog" && !handlers[url])
        return json(200, seatCatalog(state.role === "ADMIN" ? OWNER_VIEWER : STAFF_VIEWER));
      const key = init?.method === "POST" ? `POST ${url}` : url;
      return handlers[key]?.(url, init) ?? json(200, {});
    }),
  );
  return calls;
}

async function openAndSend(email = "tech@example.com") {
  render(<TeamPage />);
  fireEvent.click(await screen.findByRole("button", { name: /invite/i }));
  const input = await screen.findByPlaceholderText("colleague@example.com");
  fireEvent.change(input, { target: { value: email } });
  fireEvent.click(screen.getByRole("button", { name: /send invitation/i }));
}

const postsTo = (calls: Array<{ url: string; init?: RequestInit }>, url: string) =>
  calls.filter((c) => c.url === url && c.init?.method === "POST");
const keyOf = (c: { init?: RequestInit }) =>
  (c.init?.headers as Record<string, string>)["Idempotency-Key"];

describe("Team page at the seat limit", () => {
  beforeEach(() => {
    state.role = "ADMIN";
    state.iosShell = false;
    state.params = new URLSearchParams();
    window.localStorage.clear();
    vi.clearAllMocks();
  });
  afterEach(() => cleanup());

  it("keeps the entry and shows the price and a buy button to an owner", async () => {
    stubFetch({ "POST /api/team/invites": () => SEAT_402 });
    await openAndSend();
    const panel = await screen.findByRole("region", { name: "Technician seat needed" });
    // RA-8667: the offer appears once the server's verdict has loaded.
    expect(
      await within(panel).findByRole("button", { name: /buy a seat/i }),
    ).toBeInTheDocument();
    expect(panel).toHaveTextContent("$11");
    expect(panel).toHaveTextContent(/per month/i);
    expect(screen.getByPlaceholderText("colleague@example.com")).toHaveValue(
      "tech@example.com",
    );
  });

  it("saves the draft on a 402", async () => {
    stubFetch({ "POST /api/team/invites": () => SEAT_402 });
    await openAndSend();
    await screen.findByRole("region", { name: "Technician seat needed" });
    expect(readInviteDraft("owner_1")).toEqual({
      email: "tech@example.com",
      role: "USER",
    });
  });

  it("tells a manager to ask the owner, with no price and no button", async () => {
    state.role = "MANAGER";
    stubFetch({ "POST /api/team/invites": () => SEAT_402 });
    await openAndSend();
    const panel = await screen.findByRole("region", { name: "Technician seat needed" });
    expect(await within(panel).findByText(/ask your business owner/i)).toBeInTheDocument();
    expect(panel).not.toHaveTextContent("$");
    expect(screen.queryByRole("button", { name: /buy a seat/i })).toBeNull();
  });

  it("shows no price or purchase in the iOS shell, on the first paint", async () => {
    state.iosShell = true;
    stubFetch({ "POST /api/team/invites": () => SEAT_402 });
    await openAndSend();
    const panel = await screen.findByRole("region", { name: "Technician seat needed" });
    expect(panel).not.toHaveTextContent("$");
    expect(screen.queryByRole("button", { name: /buy a seat/i })).toBeNull();
  });

  it("RA-8667: the owner reads the cancel-any-time terms next to the buy button", async () => {
    stubFetch({ "POST /api/team/invites": () => SEAT_402 });
    await openAndSend();
    const panel = await screen.findByRole("region", { name: "Technician seat needed" });
    await screen.findByRole("button", { name: /buy a seat/i });
    expect(panel).toHaveTextContent(addonTermsLine("AUD"));
    expect(panel).toHaveTextContent(ADDON_PRICE_TERMS);
  });

  it("RA-8667: the server's verdict, not the session role, decides who sees the buy button", async () => {
    // The session says ADMIN, but the server judges this account staff (for
    // example an admin who is not the business owner): no price, no button.
    stubFetch({
      "POST /api/team/invites": () => SEAT_402,
      "/api/addons/catalog": () => json(200, seatCatalog(STAFF_VIEWER)),
    });
    await openAndSend();
    const panel = await screen.findByRole("region", { name: "Technician seat needed" });
    expect(await within(panel).findByText(/ask your business owner/i)).toBeInTheDocument();
    expect(panel).not.toHaveTextContent("$");
    expect(screen.queryByRole("button", { name: /buy a seat/i })).toBeNull();
  });

  it("RA-8667: with no verdict from the server the panel offers no button and names no owner", async () => {
    const calls = stubFetch({
      "POST /api/team/invites": () => SEAT_402,
      "/api/addons/catalog": () => json(200, { addons: [SEAT_PACK], owned: [] }),
    });
    await openAndSend();
    const panel = await screen.findByRole("region", { name: "Technician seat needed" });
    await waitFor(() =>
      expect(calls.some((c) => c.url === "/api/addons/catalog")).toBe(true),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(panel).not.toHaveTextContent("$");
    expect(panel).not.toHaveTextContent(/ask your business owner/i);
    expect(screen.queryByRole("button", { name: /buy a seat/i })).toBeNull();
  });

  it("RA-8667: in the iOS shell the panel loads no add-on catalogue", async () => {
    state.iosShell = true;
    const calls = stubFetch({ "POST /api/team/invites": () => SEAT_402 });
    await openAndSend();
    await screen.findByRole("region", { name: "Technician seat needed" });
    expect(calls.some((c) => c.url === "/api/addons/catalog")).toBe(false);
  });

  it("detects the limit by status, not by words in the message", async () => {
    stubFetch({
      "POST /api/team/invites": () =>
        json(402, { error: { code: "PAYMENT_REQUIRED", message: "email role" } }),
    });
    await openAndSend();
    expect(
      await screen.findByRole("region", { name: "Technician seat needed" }),
    ).toBeInTheDocument();
  });

  it("an in-place purchase re-enables Send, and Send is a fresh key and a real send", async () => {
    let inviteCount = 0;
    const calls = stubFetch({
      "POST /api/team/invites": () =>
        ++inviteCount === 1 ? SEAT_402 : json(200, { invite: { email: "tech@example.com" } }),
      "POST /api/addons/checkout": () => json(200, { updated: true, seats: 2 }),
    });
    await openAndSend();
    fireEvent.click(await screen.findByRole("button", { name: /buy a seat/i }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /buy a seat/i })).toBeNull(),
    );
    // Refreshing the list keeps the form mounted and moves focus to the email.
    const input = screen.getByPlaceholderText("colleague@example.com");
    await waitFor(() => expect(document.activeElement).toBe(input));

    fireEvent.click(screen.getByRole("button", { name: /send invitation/i }));
    await waitFor(() => expect(inviteCount).toBe(2));
    const posts = postsTo(calls, "/api/team/invites");
    expect(keyOf(posts[0])).not.toEqual(keyOf(posts[1]));
    await waitFor(() => expect(readInviteDraft("owner_1")).toBeNull());
  });

  it("drops the key on a refusal, so a corrected email is not a 409", async () => {
    const calls = stubFetch({ "POST /api/team/invites": () => SEAT_402 });
    await openAndSend();
    await screen.findByRole("region", { name: "Technician seat needed" });
    fireEvent.change(screen.getByPlaceholderText("colleague@example.com"), {
      target: { value: "other@example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: /send invitation/i }));
    await waitFor(() => expect(postsTo(calls, "/api/team/invites")).toHaveLength(2));
    const posts = postsTo(calls, "/api/team/invites");
    expect(keyOf(posts[0])).not.toEqual(keyOf(posts[1]));
  });

  it("keeps the key across a lost response", async () => {
    let attempt = 0;
    const calls = stubFetch({
      "POST /api/team/invites": () => {
        if (++attempt === 1) throw new TypeError("network");
        return json(200, { invite: { email: "tech@example.com" } });
      },
    });
    await openAndSend();
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: /send invitation/i }));
    await waitFor(() => expect(attempt).toBe(2));
    const posts = postsTo(calls, "/api/team/invites");
    expect(keyOf(posts[0])).toEqual(keyOf(posts[1]));
  });

  it("a first purchase saves the draft and redirects to Stripe", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign, origin: "http://t" });
    const calls = stubFetch({
      "POST /api/team/invites": () => SEAT_402,
      "POST /api/addons/checkout": () =>
        json(200, { sessionId: "cs", url: "https://stripe.test/seat" }),
    });
    await openAndSend();
    fireEvent.click(await screen.findByRole("button", { name: /buy a seat/i }));
    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith("https://stripe.test/seat"),
    );
    const body = JSON.parse(String(postsTo(calls, "/api/addons/checkout")[0].init?.body));
    expect(body).toEqual({
      addonKey: "TECHNICIAN_SEATS",
      returnTo: "team-invite",
      addingTechnician: true,
      expectedSeats: 0,
      expectedUsed: 0,
      seatTotal: 1,
    });
    expect(readInviteDraft("owner_1")?.email).toBe("tech@example.com");
    vi.unstubAllGlobals();
  });

  it("a trial owner's refusal leads to the plan, then back", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign, origin: "http://t" });
    const calls = stubFetch({
      "POST /api/team/invites": () => SEAT_402,
      "POST /api/addons/checkout": () =>
        json(403, { error: "Active subscription required", upgradeRequired: true }),
      "POST /api/create-checkout-session": () =>
        json(200, { sessionId: "cs", url: "https://stripe.test/plan" }),
    });
    await openAndSend();
    fireEvent.click(await screen.findByRole("button", { name: /buy a seat/i }));
    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith("https://stripe.test/plan"),
    );
    expect(
      JSON.parse(String(postsTo(calls, "/api/create-checkout-session")[0].init?.body)),
    ).toEqual({ plan: "monthly", returnTo: "team-invite" });
    vi.unstubAllGlobals();
  });

  it("an unpaid seat invoice shows the message and no buy button", async () => {
    stubFetch({
      "POST /api/team/invites": () => SEAT_402,
      "POST /api/addons/checkout": () =>
        json(402, { error: { code: "PAYMENT_REQUIRED", message: "unpaid invoice here" } }),
    });
    await openAndSend();
    fireEvent.click(await screen.findByRole("button", { name: /buy a seat/i }));
    expect(await screen.findByText(/unpaid invoice here/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /buy a seat/i })).toBeNull();
  });

  it("portal required resyncs once and retries before offering the portal", async () => {
    let checkout = 0;
    const calls = stubFetch({
      "POST /api/team/invites": () => SEAT_402,
      "POST /api/addons/checkout": () =>
        ++checkout === 1
          ? json(403, { error: "x", upgradeRequired: true })
          : json(403, { error: "x", upgradeRequired: true }),
      "POST /api/create-checkout-session": () =>
        json(409, { error: "You already have one", portalRequired: true, url: "https://stripe.test/portal" }),
    });
    await openAndSend();
    fireEvent.click(await screen.findByRole("button", { name: /buy a seat/i }));
    const link = await screen.findByRole("link", { name: /billing portal/i });
    expect(link).toHaveAttribute("href", "https://stripe.test/portal");
    expect(calls.some((c) => c.url === "/api/subscription?refresh=true")).toBe(true);
    expect(checkout).toBe(2);
  });

  it("a server refusal shows its message", async () => {
    stubFetch({
      "POST /api/team/invites": () => SEAT_402,
      "POST /api/addons/checkout": () =>
        json(403, { error: { code: "FORBIDDEN", message: "ask them" } }),
    });
    await openAndSend();
    fireEvent.click(await screen.findByRole("button", { name: /buy a seat/i }));
    expect(await screen.findByText("ask them")).toBeInTheDocument();
  });

  // RA-8272 item 5: only a readable reply that names an outcome releases the
  // seat purchase key. An unreadable 200 or a 5xx may have started a purchase,
  // so the next press must replay it, not buy a second seat.
  const unreadable = (status: number) => ({
    ok: status < 400,
    status,
    headers: new Headers(),
    json: async () => {
      throw new SyntaxError("Unexpected end of JSON input");
    },
  });

  it("RA-8272: an unreadable 200 keeps the seat key for the next press", async () => {
    let checkout = 0;
    const calls = stubFetch({
      "POST /api/team/invites": () => SEAT_402,
      "POST /api/addons/checkout": () =>
        ++checkout === 1 ? unreadable(200) : json(200, { updated: true, seats: 2 }),
    });
    await openAndSend();
    const buy = await screen.findByRole("button", { name: /buy a seat/i });
    fireEvent.click(buy);
    await waitFor(() => expect(checkout).toBe(1));
    await waitFor(() => expect(buy).not.toBeDisabled());
    fireEvent.click(buy);
    await waitFor(() => expect(checkout).toBe(2));
    const posts = postsTo(calls, "/api/addons/checkout");
    expect(keyOf(posts[0])).toBeTruthy();
    expect(keyOf(posts[1])).toEqual(keyOf(posts[0]));
  });

  it("RA-8272: a 5xx keeps the seat key for the next press", async () => {
    let checkout = 0;
    const calls = stubFetch({
      "POST /api/team/invites": () => SEAT_402,
      "POST /api/addons/checkout": () =>
        ++checkout === 1
          ? json(500, { error: { code: "INTERNAL", message: "boom" } })
          : json(200, { updated: true, seats: 2 }),
    });
    await openAndSend();
    const buy = await screen.findByRole("button", { name: /buy a seat/i });
    fireEvent.click(buy);
    await waitFor(() => expect(checkout).toBe(1));
    await waitFor(() => expect(buy).not.toBeDisabled());
    fireEvent.click(buy);
    await waitFor(() => expect(checkout).toBe(2));
    const posts = postsTo(calls, "/api/addons/checkout");
    expect(keyOf(posts[1])).toEqual(keyOf(posts[0]));
  });

  it("RA-8272: a readable refusal releases the key, so the next press is a new purchase", async () => {
    let checkout = 0;
    const calls = stubFetch({
      "POST /api/team/invites": () => SEAT_402,
      "POST /api/addons/checkout": () =>
        ++checkout === 1
          ? json(403, { error: { code: "FORBIDDEN", message: "ask them" } })
          : json(200, { updated: true, seats: 2 }),
    });
    await openAndSend();
    const buy = await screen.findByRole("button", { name: /buy a seat/i });
    fireEvent.click(buy);
    expect(await screen.findByText("ask them")).toBeInTheDocument();
    await waitFor(() => expect(buy).not.toBeDisabled());
    fireEvent.click(buy);
    await waitFor(() => expect(checkout).toBe(2));
    const posts = postsTo(calls, "/api/addons/checkout");
    expect(keyOf(posts[1])).not.toEqual(keyOf(posts[0]));
  });

  it("Back from Stripe resets the buy button", async () => {
    vi.stubGlobal("location", { ...window.location, assign: vi.fn(), origin: "http://t" });
    stubFetch({
      "POST /api/team/invites": () => SEAT_402,
      "POST /api/addons/checkout": () => json(200, { sessionId: "cs", url: "https://stripe.test/s" }),
    });
    await openAndSend();
    const buy = await screen.findByRole("button", { name: /buy a seat/i });
    fireEvent.click(buy);
    await waitFor(() => expect(buy).toBeDisabled());
    const event = new Event("pageshow") as Event & { persisted?: boolean };
    event.persisted = true;
    window.dispatchEvent(event);
    await waitFor(() => expect(buy).not.toBeDisabled());
    vi.unstubAllGlobals();
  });
});

describe("Team page returning to the invite", () => {
  beforeEach(() => {
    state.role = "ADMIN";
    state.iosShell = false;
    window.localStorage.clear();
    vi.clearAllMocks();
  });
  afterEach(() => cleanup());

  it("invite=1 opens the form with the draft restored and focus on the email", async () => {
    saveInviteDraft("owner_1", { email: "kept@example.com", role: "USER" });
    state.params = new URLSearchParams("invite=1");
    stubFetch({});
    render(<TeamPage />);
    const input = await screen.findByPlaceholderText("colleague@example.com");
    await waitFor(() => expect(input).toHaveValue("kept@example.com"));
    await waitFor(() => expect(document.activeElement).toBe(input));
  });

  it("cancelled checkout says nothing was charged and keeps the entry", async () => {
    saveInviteDraft("owner_1", { email: "kept@example.com", role: "USER" });
    state.params = new URLSearchParams("invite=1&checkout=cancelled");
    stubFetch({});
    render(<TeamPage />);
    expect(await screen.findByText(/nothing was charged/i)).toBeInTheDocument();
    const input = await screen.findByPlaceholderText("colleague@example.com");
    await waitFor(() => expect(input).toHaveValue("kept@example.com"));
  });

  it("a partial send clears the draft: the invite already exists", async () => {
    saveInviteDraft("owner_1", { email: "kept@example.com", role: "USER" });
    state.params = new URLSearchParams("invite=1");
    stubFetch({
      "POST /api/team/invites": () => json(200, { partial: true, message: "saved, email failed" }),
    });
    render(<TeamPage />);
    const input = await screen.findByPlaceholderText("colleague@example.com");
    await waitFor(() => expect(input).toHaveValue("kept@example.com"));
    fireEvent.click(screen.getByRole("button", { name: /send invitation/i }));
    await waitFor(() => expect(readInviteDraft("owner_1")).toBeNull());
  });

  it("a 5xx does not clear the draft", async () => {
    saveInviteDraft("owner_1", { email: "kept@example.com", role: "USER" });
    state.params = new URLSearchParams("invite=1");
    const calls = stubFetch({
      "POST /api/team/invites": () => json(500, { error: { message: "boom" } }),
    });
    render(<TeamPage />);
    const input = await screen.findByPlaceholderText("colleague@example.com");
    await waitFor(() => expect(input).toHaveValue("kept@example.com"));
    fireEvent.click(screen.getByRole("button", { name: /send invitation/i }));
    await waitFor(() => expect(postsTo(calls, "/api/team/invites")).toHaveLength(1));
    await waitFor(() => expect(readInviteDraft("owner_1")?.email).toBe("kept@example.com"));
  });
});

// RA-8667 review round 1: the panel's control is the shared addonControl
// reading of the seat pack's verdict, and the Team page sells a seat from one
// place at a time.
describe("RA-8667: the seat panel draws the control the verdict gives", () => {
  beforeEach(() => {
    state.userId = "owner_1";
    state.role = "ADMIN";
    state.iosShell = false;
    state.params = new URLSearchParams();
    window.localStorage.clear();
    vi.clearAllMocks();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const CASES = [
    {
      name: "choose_plan (owner, plan cancelled)",
      viewer: { ...OWNER_VIEWER, subscriptionStatus: "CANCELED" },
      owned: [] as string[],
      action: "choose_plan",
      link: "Choose a plan",
    },
    {
      name: "manage (owner holds seats, plan past due)",
      viewer: { ...OWNER_VIEWER, subscriptionStatus: "PAST_DUE" },
      owned: ["TECHNICIAN_SEATS"],
      action: "manage",
      link: "Manage",
    },
  ];

  for (const c of CASES) {
    it(`${c.name}: no Buy a seat, a ${c.link} link with the price, no seat checkout`, async () => {
      const catalog = withServerVerdicts({ addons: [SEAT_PACK], owned: c.owned }, c.viewer);
      // The real judge gives this action for this viewer; the test checks its fixture.
      expect(catalog.access.TECHNICIAN_SEATS.action).toBe(c.action);
      const calls = stubFetch({
        "POST /api/team/invites": () => SEAT_402,
        "/api/addons/catalog": () => json(200, catalog),
      });
      await openAndSend();
      const panel = await screen.findByRole("region", { name: "Technician seat needed" });
      const link = await within(panel).findByRole("link", { name: c.link });
      expect(link).toHaveAttribute("href", "/dashboard/subscription");
      expect(panel).toHaveTextContent("$11");
      expect(panel).toHaveTextContent(addonTermsLine("AUD"));
      expect(within(panel).queryByRole("button", { name: /buy a seat/i })).toBeNull();
      expect(postsTo(calls, "/api/addons/checkout")).toHaveLength(0);
    });
  }

  it("a payment-due trial seat and an invite at the limit show one Buy a seat, not two", async () => {
    stubFetch({
      "/api/team/members": () => json(200, { members: [], seatPaymentDue: true, seatOrder: { held: 0, used: 1, buy: 1, buyForInvite: 1 } }),
      "POST /api/team/invites": () => SEAT_402,
    });
    render(<TeamPage />);
    // Before the invite: the trial seat panel is the one place that sells.
    expect(await screen.findByRole("button", { name: /buy a seat/i })).toBeInTheDocument();
    expect(screen.queryByTestId("addon-offer-TECHNICIAN_SEATS")).toBeNull();

    fireEvent.click(await screen.findByRole("button", { name: /invite member/i }));
    const input = await screen.findByPlaceholderText("colleague@example.com");
    fireEvent.change(input, { target: { value: "tech@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: /send invitation/i }));

    // After the 402 both panels are open; only the invite form's panel sells.
    await waitFor(() =>
      expect(screen.getAllByRole("region", { name: "Technician seat needed" })).toHaveLength(2),
    );
    expect(await screen.findByText(/add the seat from the invite form below/i)).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: /buy a seat/i })).toHaveLength(1),
    );
    const [trialPanel, invitePanel] = screen.getAllByRole("region", {
      name: "Technician seat needed",
    });
    expect(within(trialPanel).queryByRole("button", { name: /buy a seat/i })).toBeNull();
    expect(within(invitePanel).getByRole("button", { name: /buy a seat/i })).toBeInTheDocument();
  });

  const sentOrders = () =>
    vi.mocked(fetch).mock.calls
      .filter(([u]) => u === "/api/addons/checkout")
      .map(([, init]) => JSON.parse(String(init?.body)));
  const tooFew = (held: number, buy: number) =>
    json(200, {
      members: [{ id: "t1", name: "Sam Field", email: "sam@example.com", role: "USER", managedById: null, createdAt: "2026-12-01T00:00:00Z" }],
      seatPaymentDue: true,
      seatLock: "too_few",
      seatOrder: { held, used: held + buy, buy, buyForInvite: buy + 1 },
    });

  it("says how many paid seats are missing, and orders exactly the number on the button", async () => {
    stubFetch({
      "/api/team/members": () => tooFew(1, 2),
      "POST /api/team/invites": () => SEAT_402,
      "POST /api/addons/checkout": () => json(200, { updated: true, seats: 3 }),
    });
    render(<TeamPage />);
    expect(await screen.findByText(/more technicians than paid seats/i)).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Buy 2 seats" }));
    await waitFor(() => expect(sentOrders()).toHaveLength(1));
    expect(sentOrders()[0]).toEqual({
      addonKey: "TECHNICIAN_SEATS", returnTo: "team-invite", addingTechnician: false, expectedSeats: 1, expectedUsed: 3, seatTotal: 3,
    });

    fireEvent.click(await screen.findByRole("button", { name: /invite member/i }));
    fireEvent.change(await screen.findByPlaceholderText("colleague@example.com"), { target: { value: "tech@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: /send invitation/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Buy 3 seats" }));
    await waitFor(() => expect(sentOrders()).toHaveLength(2));
    expect(sentOrders()[1]).toMatchObject({ addingTechnician: true, expectedSeats: 1, seatTotal: 4 });
  });

  it("reads the number again when checkout says it changed, and keeps saying why", async () => {
    let buy = 2;
    stubFetch({
      "/api/team/members": () => tooFew(1, buy),
      "POST /api/addons/checkout": () => {
        buy = 1;
        return json(409, { error: { code: "CONFLICT", message: "Your team changed. Nothing was charged." } });
      },
    });
    render(<TeamPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Buy 2 seats" }));
    expect(await screen.findByRole("button", { name: "Buy a seat" })).toBeInTheDocument();
    expect(screen.getByText(/nothing was charged/i)).toBeInTheDocument();
  });

  it("offers the new number once a technician becomes a manager", async () => {
    let buy = 2;
    stubFetch({
      "/api/team/members": () => tooFew(1, buy),
      "/api/team/members/t1": () => {
        buy = 1;
        return json(200, { message: "Role updated" });
      },
    });
    render(<TeamPage />);
    expect(await screen.findByRole("button", { name: "Buy 2 seats" })).toBeInTheDocument();
    fireEvent.change(screen.getByDisplayValue("Technician"), { target: { value: "MANAGER" } });
    expect(await screen.findByRole("button", { name: "Buy a seat" })).toBeInTheDocument();
  });

  // The server's stored answer for a key, which is what settles it.
  const replayed = (status: number, body: unknown) => ({
    ...json(status, body),
    headers: new Headers({ "Idempotent-Replayed": "true" }),
  });

  it("sells nothing until it knows how many seats are needed, and keeps the invite", async () => {
    let up = false;
    stubFetch({
      "/api/team/members": () =>
        up
          ? json(200, { members: [], seatOrder: { held: 1, used: 3, buy: 1, buyForInvite: 3 } })
          : json(500, { error: "down" }),
      "POST /api/team/invites": () => SEAT_402,
    });
    await openAndSend();
    const again = await screen.findByRole("button", { name: "Check again" });
    expect(screen.queryByRole("button", { name: /^buy/i })).toBeNull();
    up = true;
    fireEvent.click(again);
    // Three: two technicians already here without a paid seat, and the one invited.
    expect(await screen.findByRole("button", { name: "Buy 3 seats" })).toBeInTheDocument();
    expect(screen.getByPlaceholderText("colleague@example.com")).toHaveValue("tech@example.com");
  });

  it("says to send the invite again when a seat has come free", async () => {
    stubFetch({
      "/api/team/members": () => json(200, { members: [], seatOrder: { held: 2, used: 1, buy: 1, buyForInvite: 0 } }),
      "POST /api/team/invites": () => SEAT_402,
    });
    await openAndSend();
    expect(await screen.findByText(/a seat is available now/i)).toBeInTheDocument();
    expect(screen.queryByText(/all your technician seats are in use/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /^buy/i })).toBeNull();
  });

  it("sends an order whose reply was lost again as it was, and names it until it is settled", async () => {
    let buy = 2;
    let online = false;
    stubFetch({
      "/api/team/members": () => tooFew(1, buy),
      "/api/team/members/t1": () => {
        buy = 1;
        return json(200, { message: "Role updated" });
      },
      "POST /api/addons/checkout": () => {
        if (!online) throw new TypeError("Failed to fetch");
        return replayed(409, { error: { code: "CONFLICT", message: "Your team changed. Nothing was charged." } });
      },
    });
    render(<TeamPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Buy 2 seats" }));
    expect(await screen.findByText(/could not reach the server/i)).toBeInTheDocument();
    fireEvent.change(screen.getByDisplayValue("Technician"), { target: { value: "MANAGER" } });
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.filter(([u]) => u === "/api/team/members")).toHaveLength(2));
    online = true;
    fireEvent.click(screen.getByRole("button", { name: "Buy 2 seats" }));
    expect(await screen.findByRole("button", { name: "Buy a seat" })).toBeInTheDocument();
    expect(sentOrders()).toHaveLength(2);
    expect(sentOrders()[1]).toEqual(sentOrders()[0]);
  });

  it("points to the unpaid invoice, not an ended free seat, when bought seats are off", async () => {
    stubFetch({
      "/api/team/members": () => json(200, { members: [], seatPaymentDue: true, seatLock: "not_paid", seatOrder: { held: 0, used: 3, buy: 3, buyForInvite: 4 } }),
    });
    render(<TeamPage />);
    expect(await screen.findByText(/seats aren't being paid for/i)).toBeInTheDocument();
    expect(screen.queryByText(/free trial seat has ended/i)).toBeNull();
    expect(await screen.findByRole("link", { name: "Subscription settings" })).toHaveAttribute("href", "/dashboard/subscription");
  });

  it("closing the invite form hands the sale back to the trial seat panel", async () => {
    stubFetch({
      "/api/team/members": () => json(200, { members: [], seatPaymentDue: true, seatOrder: { held: 0, used: 1, buy: 1, buyForInvite: 1 } }),
      "POST /api/team/invites": () => SEAT_402,
    });
    render(<TeamPage />);
    fireEvent.click(await screen.findByRole("button", { name: /invite member/i }));
    const input = await screen.findByPlaceholderText("colleague@example.com");
    fireEvent.change(input, { target: { value: "tech@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: /send invitation/i }));
    expect(await screen.findByText(/add the seat from the invite form below/i)).toBeInTheDocument();

    // The header button reads Cancel while the form is open; it closes the form.
    fireEvent.click(screen.getAllByRole("button", { name: /^cancel$/i })[0]);
    await waitFor(() =>
      expect(screen.getAllByRole("region", { name: "Technician seat needed" })).toHaveLength(1),
    );
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: /buy a seat/i })).toHaveLength(1),
    );
    expect(screen.queryByText(/add the seat from the invite form below/i)).toBeNull();
  });

  it("a failed catalogue load gives no control, no price and no owner line", async () => {
    const calls = stubFetch({
      "POST /api/team/invites": () => SEAT_402,
      "/api/addons/catalog": () => json(500, { error: { message: "boom" } }),
    });
    await openAndSend();
    const panel = await screen.findByRole("region", { name: "Technician seat needed" });
    await waitFor(() =>
      expect(calls.some((c) => c.url === "/api/addons/catalog")).toBe(true),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(panel).not.toHaveTextContent("$");
    expect(panel).not.toHaveTextContent(/ask your business owner/i);
    expect(within(panel).queryByRole("button")).toBeNull();
    expect(within(panel).queryByRole("link")).toBeNull();
  });

  it("a panel that does not sell says where the seat is sold and loads nothing", async () => {
    const calls = stubFetch({});
    render(
      <SeatLimitPanel
        headline="Headline here."
        sells={false}
        soldElsewhere="Sold over there."
        order={null}
        onRefresh={() => undefined}
        onBeforeBuy={() => undefined}
        onSeatAdded={() => undefined}
      />,
    );
    const panel = screen.getByRole("region", { name: "Technician seat needed" });
    expect(panel).toHaveTextContent("Headline here.");
    expect(panel).toHaveTextContent("Sold over there.");
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.some((c) => c.url === "/api/addons/catalog")).toBe(false);
    expect(within(panel).queryByRole("button")).toBeNull();
  });

  it("in the iOS shell the non-selling panel shows its headline and no billing words", async () => {
    state.iosShell = true;
    const calls = stubFetch({
      "/api/team/members": () => json(200, { members: [], seatPaymentDue: true, seatOrder: { held: 0, used: 1, buy: 1, buyForInvite: 1 } }),
      "POST /api/team/invites": () => SEAT_402,
    });
    render(<TeamPage />);
    fireEvent.click(await screen.findByRole("button", { name: /invite member/i }));
    const input = await screen.findByPlaceholderText("colleague@example.com");
    fireEvent.change(input, { target: { value: "tech@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: /send invitation/i }));
    await waitFor(() =>
      expect(screen.getAllByRole("region", { name: "Technician seat needed" })).toHaveLength(2),
    );
    expect(screen.getByText(/your free trial seat has ended/i)).toBeInTheDocument();
    expect(screen.queryByText(/add the seat from the invite form below/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /buy a seat/i })).toBeNull();
    expect(calls.some((c) => c.url === "/api/addons/catalog")).toBe(false);
  });

  describe("a verdict belongs to the account it was fetched for", () => {
    type Deferred = { url: string; resolve: (body: unknown) => void };
    function deferredCatalog() {
      const pending: Deferred[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(
          (input: string) =>
            new Promise((resolve) => {
              pending.push({ url: String(input), resolve: (body) => resolve(json(200, body)) });
            }),
        ),
      );
      return pending;
    }
    const panel = () => (
      <SeatLimitPanel order={{ held: 0, used: 1, buy: 1, buyForInvite: 2 }} onRefresh={() => undefined} onBeforeBuy={() => undefined} onSeatAdded={() => undefined} />
    );

    it("a new signed-in account never sees the old account's Buy a seat", async () => {
      const pending = deferredCatalog();
      const view = render(panel());
      await waitFor(() => expect(pending).toHaveLength(1));
      pending[0].resolve(seatCatalog(OWNER_VIEWER));
      expect(await screen.findByRole("button", { name: /buy a seat/i })).toBeInTheDocument();

      state.userId = "staff_2";
      state.role = "USER";
      view.rerender(panel());
      // Before the new account's reply: no control at all.
      expect(screen.queryByRole("button", { name: /buy a seat/i })).toBeNull();
      await waitFor(() => expect(pending).toHaveLength(2));
      pending[1].resolve(seatCatalog(STAFF_VIEWER));
      expect(await screen.findByText(/ask your business owner/i)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /buy a seat/i })).toBeNull();
    });

    it("a late reply for the previous account is dropped", async () => {
      const pending = deferredCatalog();
      const view = render(panel());
      await waitFor(() => expect(pending).toHaveLength(1));

      state.userId = "staff_2";
      state.role = "USER";
      view.rerender(panel());
      await waitFor(() => expect(pending).toHaveLength(2));
      // The owner's reply arrives after the switch: it must not be shown.
      pending[0].resolve(seatCatalog(OWNER_VIEWER));
      await new Promise((r) => setTimeout(r, 0));
      expect(screen.queryByRole("button", { name: /buy a seat/i })).toBeNull();
      pending[1].resolve(seatCatalog(STAFF_VIEWER));
      expect(await screen.findByText(/ask your business owner/i)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /buy a seat/i })).toBeNull();
    });
  });

  // Review round 3 (Codex, head 8671d08b): the verdict was tied to the
  // account, but the offer's own checkout state (portal link, blocked flag,
  // message) and a checkout reply in flight were not. AccountScope now
  // remounts the whole offer per account, and a reply that outlives it
  // changes nothing.
  describe("the offer's checkout state belongs to the account that made it", () => {
    const PORTAL_A = "https://stripe.test/portal-owner-1";
    const onSeatAdded = vi.fn();
    const panel = () => (
      <SeatLimitPanel order={{ held: 0, used: 1, buy: 1, buyForInvite: 2 }} onRefresh={() => undefined} onBeforeBuy={() => undefined} onSeatAdded={onSeatAdded} />
    );
    /** The catalogue answers at once for whoever is signed in; checkout waits. */
    function heldCheckout() {
      const held: Array<(r: unknown) => void> = [];
      stubFetch({
        "POST /api/addons/checkout": () => new Promise((resolve) => held.push(resolve)),
      });
      return held;
    }
    /** Owner 1 presses Buy a seat, then owner 2 signs in before the reply. */
    async function pressThenSwitch() {
      const held = heldCheckout();
      const view = render(panel());
      fireEvent.click(await screen.findByRole("button", { name: /buy a seat/i }));
      await waitFor(() => expect(held).toHaveLength(1));
      state.userId = "owner_2";
      view.rerender(panel());
      return held;
    }

    it("a billing portal link for one account is gone when another signs in", async () => {
      stubFetch({
        "POST /api/addons/checkout": () =>
          json(409, { error: "Open billing to add a seat.", portalRequired: true, url: PORTAL_A }),
      });
      const view = render(panel());
      fireEvent.click(await screen.findByRole("button", { name: /buy a seat/i }));
      expect(await screen.findByRole("link", { name: /billing portal/i })).toHaveAttribute(
        "href",
        PORTAL_A,
      );
      expect(screen.getByRole("alert")).toHaveTextContent("Open billing to add a seat.");

      state.userId = "owner_2";
      view.rerender(panel());
      expect(screen.queryByRole("link", { name: /billing portal/i })).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      // The new owner's own verdict gives them their own, unblocked offer.
      expect(await screen.findByRole("button", { name: /buy a seat/i })).toBeEnabled();
    });

    it("a checkout reply made for the previous account redirects nowhere", async () => {
      const assign = vi.fn();
      vi.stubGlobal("location", { ...window.location, assign, origin: "http://t" });
      const held = await pressThenSwitch();
      held[0](json(200, { sessionId: "cs_a", url: "https://stripe.test/seat-owner-1" }));
      await new Promise((r) => setTimeout(r, 0));
      expect(assign).not.toHaveBeenCalled();
      expect(await screen.findByRole("button", { name: /buy a seat/i })).toBeEnabled();
    });

    it("a late portal reply for the previous account shows no link and no message", async () => {
      const held = await pressThenSwitch();
      held[0](json(409, { error: "Open billing.", portalRequired: true, url: PORTAL_A }));
      await new Promise((r) => setTimeout(r, 0));
      expect(screen.queryByRole("link", { name: /billing portal/i })).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(await screen.findByRole("button", { name: /buy a seat/i })).toBeEnabled();
    });

    it("a late seat-added reply for the previous account calls nothing", async () => {
      onSeatAdded.mockClear();
      const held = await pressThenSwitch();
      held[0](json(200, { updated: true, seats: 3 }));
      await new Promise((r) => setTimeout(r, 0));
      expect(onSeatAdded).not.toHaveBeenCalled();
    });
  });

  // Review round 4 (Codex, head d1997006): the Team page's own payment due
  // and seat limit flags pick the seat seller, and they outlived the account.
  // The dashboard layout now puts every page in AccountScope
  // (app/dashboard/__tests__/account-scope-layout.test.tsx proves the layout
  // does); here the Team page runs inside that scope, as it does in the app.
  it("a new owner gets their own seat seller, not the previous owner's payment due", async () => {
    stubFetch({
      "/api/team/members": () =>
        json(200, { members: [], seatPaymentDue: state.userId === "owner_1" }),
    });
    const page = () => (
      <AccountScope>
        <TeamPage />
      </AccountScope>
    );
    const view = render(page());
    // Owner 1 has a trial seat with payment due: the trial panel sells.
    expect(await screen.findByText(/your free trial seat has ended/i)).toBeInTheDocument();
    expect(screen.queryByTestId("addon-offer-TECHNICIAN_SEATS")).toBeNull();

    state.userId = "owner_2";
    view.rerender(page());
    // Owner 2 owes nothing: no trial panel, and the pack is offered to them.
    expect(await screen.findByTestId("addon-offer-TECHNICIAN_SEATS")).toBeInTheDocument();
    expect(screen.queryByText(/your free trial seat has ended/i)).toBeNull();
    expect(screen.queryByRole("region", { name: "Technician seat needed" })).toBeNull();
  });
});
