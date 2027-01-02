// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/capacitor/BillingGate", () => ({
  default: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("react-hot-toast", () => ({ default: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/components/billing/CancelSubscriptionDialog", () => ({
  CancelSubscriptionDialog: ({ subscriptionId }: { subscriptionId: string | null }) => <p>cancels {subscriptionId}</p>,
}));

import toast from "react-hot-toast";
import SubscriptionPage from "../page";

const plan = (name: string, extra: object = {}) => ({
  id: "sub_1",
  status: "active",
  currentPeriodStart: 1_780_000_000,
  currentPeriodEnd: 1_782_592_000,
  cancelAtPeriodEnd: false,
  plan: { name, amount: 9900, currency: "aud", interval: "month" },
  ...extra,
});

/** Requests for the subscription, in the order the page made them, each answered when the test says. */
let asked: { url: string; answer: (body: unknown, status?: number) => Promise<void> }[] = [];

describe("the Subscription page", () => {
  beforeEach(() => {
    asked = [];
    vi.clearAllMocks();
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        /^\/api\/subscription(\?|$)/.test(String(url))
          ? new Promise<Response>((resolve) => {
              asked.push({
                url: String(url),
                answer: (body, status = 200) =>
                  act(async () => {
                    resolve(Response.json(body, { status }));
                  }),
              });
            })
          : Promise.resolve(Response.json({})),
      ),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const refresh = async () => {
    fireEvent.click(await screen.findByRole("button", { name: /^refresh$/i }));
    await waitFor(() => expect(asked.length).toBeGreaterThan(1));
  };

  /** A refresh is under way when the plan is taken up again, and the page asks once more. */
  const askTwice = async () => {
    render(<SubscriptionPage />);
    await asked[0].answer({ subscription: plan("Monthly Plan", { cancelAtPeriodEnd: true }) });
    await refresh();
    fireEvent.click(screen.getByRole("button", { name: /reactivate/i }));
    await waitFor(() => expect(asked).toHaveLength(3));
    await asked[2].answer({ subscription: plan("Plan as it is") });
    expect(await screen.findByText("Plan as it is")).toBeInTheDocument();
  };

  it("keeps the newest answer when an older one comes back after it", async () => {
    await askTwice();
    await asked[1].answer({ subscription: plan("Plan as it was", { cancelAtPeriodEnd: true }) });
    expect(screen.getByText("Plan as it is")).toBeInTheDocument();
    expect(screen.queryByText("Plan as it was")).toBeNull();
  });

  it("keeps the newest answer when an older request fails after it", async () => {
    await askTwice();
    await asked[1].answer({ error: "Could not load" }, 500);
    expect(screen.getByText("Plan as it is")).toBeInTheDocument();
    expect(screen.queryByText("Could not load")).toBeNull();
  });

  it("says so when a refresh could not reach Stripe", async () => {
    render(<SubscriptionPage />);
    await asked[0].answer({ subscription: plan("Monthly Plan") });
    await refresh();
    await asked[1].answer({ subscription: plan("Monthly Plan"), refreshed: false });
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("could not get the latest from Stripe")));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("says lifetime access is paid for, not that it costs nothing a month", async () => {
    const { container } = render(<SubscriptionPage />);
    await asked[0].answer({
      subscription: plan("Lifetime", {
        currentPeriodStart: null,
        currentPeriodEnd: null,
        plan: { name: "Lifetime", amount: 0, currency: "aud", interval: "once" },
      }),
    });
    expect(await screen.findByText("Paid once")).toBeInTheDocument();
    expect(screen.getByText("Nothing more to pay")).toBeInTheDocument();
    expect(container).not.toHaveTextContent("$0");
  });

  it("says a price in the currency's own units", async () => {
    render(<SubscriptionPage />);
    await asked[0].answer({
      subscription: plan("Monthly Plan", { plan: { name: "Monthly Plan", amount: 9900, currency: "jpy", interval: "month" } }),
    });
    expect(await screen.findByText(/9,900/)).toBeInTheDocument();
  });

  it("keeps the newest list of packs when an older one comes back after it", async () => {
    const lists: ((owned: string[]) => Promise<void>)[] = [];
    const others = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((url, init) =>
      String(url).startsWith("/api/addons/catalog")
        ? new Promise<Response>((resolve) => {
            lists.push((owned) =>
              act(async () =>
                resolve(
                  Response.json({
                    owned,
                    addons: [{ sku: "BOOKKEEPING", name: "Bookkeeping pack", description: "", amount: 29, currency: "AUD", interval: "month" }],
                  }),
                ),
              ),
            );
          })
        : others(url, init),
    );
    const { container } = render(<SubscriptionPage />);
    await asked[0].answer({ subscription: plan("Monthly Plan") });
    await refresh();
    await asked[1].answer({ subscription: plan("Monthly Plan"), refreshed: true });
    await waitFor(() => expect(lists).toHaveLength(2));
    await lists[1](["BOOKKEEPING"]);
    await screen.findByText("Bookkeeping pack");
    const newest = container.innerHTML;
    await lists[0]([]);
    expect(container.innerHTML).toBe(newest);
  });

  it("shows no price and no dates it was not given", async () => {
    const { container } = render(<SubscriptionPage />);
    await asked[0].answer({
      subscription: plan("Yearly Plan", {
        currentPeriodStart: null,
        currentPeriodEnd: null,
        cancelAtPeriodEnd: true,
        plan: { name: "Yearly Plan", amount: null, currency: "aud", interval: "year" },
      }),
    });
    expect(await screen.findByText("The price is on your invoices")).toBeInTheDocument();
    expect(screen.getByText("Your billing dates are on your invoices")).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/1970|Invalid Date|NaN/);
  });

  /** Answers one address by hand, and the others as before. */
  const answerFor = (path: string, answer: () => Promise<Response>) => {
    const others = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((url, init) => (String(url).startsWith(path) ? answer() : others(url, init)));
  };
  const PACK = { sku: "BOOKKEEPING", name: "Bookkeeping pack", description: "", amount: 29, currency: "AUD", interval: "month" };

  it("brings the month's allowance up to date with the plan", async () => {
    let allowance = 50;
    answerFor("/api/user/profile", async () => Response.json({ profile: { planReportAllowance: allowance } }));
    render(<SubscriptionPage />);
    await asked[0].answer({ subscription: plan("Monthly Plan") });
    expect(await screen.findByText("50 inspection reports per month")).toBeInTheDocument();
    await refresh();
    allowance = 70;
    await asked[1].answer({ subscription: plan("Yearly Plan"), refreshed: true });
    expect(await screen.findByText("70 inspection reports per month")).toBeInTheDocument();
  });

  it("never shows packs from before a refresh after it, and says when they can't be loaded", async () => {
    const lists: ((body: unknown, status?: number) => Promise<void>)[] = [];
    answerFor("/api/addons/catalog", () =>
      new Promise<Response>((resolve) => {
        lists.push((body, status = 200) => act(async () => resolve(Response.json(body, { status }))));
      }),
    );
    render(<SubscriptionPage />);
    await asked[0].answer({ subscription: plan("Monthly Plan") });
    await refresh();
    await lists[0]({ owned: ["BOOKKEEPING"], addons: [PACK] });
    expect(screen.queryByText("Bookkeeping pack")).toBeNull();
    await asked[1].answer({ subscription: plan("Monthly Plan"), refreshed: true });
    await waitFor(() => expect(lists).toHaveLength(2));
    await lists[1]({}, 500);
    expect(await screen.findByText(/couldn.t load your add-on packs/)).toBeInTheDocument();
    expect(screen.queryByText("Bookkeeping pack")).toBeNull();
    expect(screen.queryByText(/No add-on packs active yet/)).toBeNull();
  });

  const lifetime = (alsoCharged: { id: string | null } | null) =>
    plan("Lifetime", {
      id: null,
      currentPeriodStart: null,
      currentPeriodEnd: null,
      alsoCharged,
      plan: { name: "Lifetime", amount: 0, currency: "aud", interval: "once" },
    });

  it("says when a plan from before lifetime access is still charged, and cancels that one", async () => {
    render(<SubscriptionPage />);
    await asked[0].answer({ subscription: lifetime({ id: "sub_earlier" }) });
    expect(await screen.findByText(/plan you had before it is still being charged/)).toBeInTheDocument();
    expect(screen.queryByText("Nothing more to pay")).toBeNull();
    expect(screen.getByRole("button", { name: "Cancel the earlier plan" })).toBeEnabled();
    expect(screen.getByText("cancels sub_earlier")).toBeInTheDocument();
  });

  it.each([
    ["nothing else is charged", { id: null }, /Nothing more to pay/],
    ["Stripe can't say", null, /couldn.t check with Stripe whether an earlier plan/],
  ])("offers nothing to cancel with lifetime access when %s", async (_what, alsoCharged, words) => {
    render(<SubscriptionPage />);
    await asked[0].answer({ subscription: lifetime(alsoCharged) });
    expect(await screen.findByText(words)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /cancel/i })).toBeNull();
  });

  it("says it doesn't know whether the plan ends when Stripe couldn't be asked", async () => {
    render(<SubscriptionPage />);
    await asked[0].answer({ subscription: plan("Monthly Plan", { cancelAtPeriodEnd: null }) });
    expect(await screen.findByText(/couldn.t check with Stripe whether your subscription is set to end/)).toBeInTheDocument();
  });

  it("names the day the plan was told to end, and takes up the plan it shows", async () => {
    render(<SubscriptionPage />);
    const endsAt = Date.UTC(2027, 4, 20, 2) / 1000;
    await asked[0].answer({ subscription: plan("Monthly Plan", { cancelAtPeriodEnd: true, endsAt }) });
    expect(await screen.findByText(/ends on .*20.*2027/)).toBeInTheDocument();
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: /reactivate/i })));
    const sent = vi.mocked(fetch).mock.calls.find(([url]) => String(url) === "/api/reactivate-subscription");
    expect(JSON.parse(String(sent?.[1]?.body))).toEqual({ subscriptionId: "sub_1" });
  });
});
