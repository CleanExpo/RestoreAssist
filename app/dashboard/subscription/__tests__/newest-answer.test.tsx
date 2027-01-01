// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/capacitor/BillingGate", () => ({
  default: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("react-hot-toast", () => ({ default: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/components/billing/CancelSubscriptionDialog", () => ({ CancelSubscriptionDialog: () => null }));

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
});
