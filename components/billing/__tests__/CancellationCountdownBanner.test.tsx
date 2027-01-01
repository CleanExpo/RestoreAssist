// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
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

  it("names no date when Stripe gave none, and still offers to take the plan up again", async () => {
    answers(null);
    const { container } = render(<CancellationCountdownBanner />);
    expect(await screen.findByText(/at the end of this billing period/)).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/1970|today|Invalid|NaN/);
    expect(screen.getByRole("button", { name: /reactivate/i })).toBeEnabled();
  });
});
