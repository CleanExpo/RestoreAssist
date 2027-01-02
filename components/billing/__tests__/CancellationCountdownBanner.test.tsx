// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { subscriptionChanged } from "@/lib/billing/subscription-changed";
import { CancellationCountdownBanner } from "../CancellationCountdownBanner";

const answers = (currentPeriodEnd: number | null) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ subscription: { cancelAtPeriodEnd: true, currentPeriodEnd } })),
  );

describe("CancellationCountdownBanner", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("counts the days that are left", async () => {
    answers(Math.floor(Date.now() / 1000) + 3 * 86_400 - 60);
    render(<CancellationCountdownBanner />);
    expect(await screen.findByText(/in 3 days/)).toBeInTheDocument();
  });

  it("goes by the newest answer once the page changed the plan", async () => {
    const waiting: ((cancelAtPeriodEnd: boolean) => Promise<void>)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            waiting.push((cancelAtPeriodEnd) =>
              act(async () => resolve(Response.json({ subscription: { cancelAtPeriodEnd, currentPeriodEnd: null } }))),
            );
          }),
      ),
    );
    render(<CancellationCountdownBanner />);
    await waiting[0](true);
    expect(await screen.findByRole("button", { name: /reactivate/i })).toBeInTheDocument();
    act(subscriptionChanged);
    act(subscriptionChanged);
    await waiting[2](false);
    await waitFor(() => expect(screen.queryByRole("button", { name: /reactivate/i })).toBeNull());
    await waiting[1](true);
    expect(screen.queryByRole("button", { name: /reactivate/i })).toBeNull();
  });

  it("names no date when Stripe gave none, and still offers to take the plan up again", async () => {
    answers(null);
    const { container } = render(<CancellationCountdownBanner />);
    expect(await screen.findByText(/at the end of this billing period/)).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/1970|today|Invalid|NaN/);
    expect(screen.getByRole("button", { name: /reactivate/i })).toBeEnabled();
  });

  describe("when the plan is taken up again", () => {
    const shown = async () => {
      answers(null);
      render(<CancellationCountdownBanner />);
      await screen.findByRole("button", { name: /reactivate/i });
      vi.stubGlobal("fetch", vi.fn(async () => Response.json({}, { status: 500 })));
    };
    const gone = () => expect(screen.queryByRole("button", { name: /reactivate/i })).toBeNull();

    it("goes at once, though nothing more can be loaded", async () => {
      await shown();
      await act(async () => subscriptionChanged("resumed"));
      gone();
    });

    it("goes in the other tabs too", async () => {
      subscriptionChanged("resumed");
      const newValue = window.localStorage.getItem("subscription-changed");
      await shown();
      expect(newValue).toMatch(/^resumed:/);
      await act(async () => window.dispatchEvent(new StorageEvent("storage", { key: "subscription-changed", newValue })));
      gone();
    });
  });

  it("stays when Stripe couldn't be asked", async () => {
    answers(null);
    render(<CancellationCountdownBanner />);
    await screen.findByRole("button", { name: /reactivate/i });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ subscription: { cancelAtPeriodEnd: null } })));
    await act(async () => subscriptionChanged());
    expect(screen.getByRole("button", { name: /reactivate/i })).toBeInTheDocument();
  });

  it("counts to the day it was told to end, and names the plan it takes up again", async () => {
    const day = 86_400;
    const today = Math.floor(Date.now() / 1000);
    const ask = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({
        subscription: { id: "sub_1", cancelAtPeriodEnd: true, currentPeriodEnd: today + 20 * day, endsAt: today + 3 * day - 60 },
      }),
    );
    vi.stubGlobal("fetch", ask);
    render(<CancellationCountdownBanner />);
    expect(await screen.findByText(/in 3 days/)).toBeInTheDocument();
    ask.mockResolvedValue(Response.json({ error: { message: "No" } }, { status: 409 }));
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: /reactivate/i })));
    const [url, init] = ask.mock.calls[1];
    expect(url).toBe("/api/reactivate-subscription");
    expect(JSON.parse(String(init?.body))).toEqual({ subscriptionId: "sub_1" });
  });
});
