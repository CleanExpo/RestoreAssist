// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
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
});
