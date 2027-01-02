// @vitest-environment jsdom
/**
 * RA-8699: the seat line on the Field Technician Seat card. It once read "1 of 0 seats
 * in use" for a business on trial whose technician held the free trial seat:
 * the catalogue sends the free seat as `free`, and the card ignored it.
 *
 * These tests fail if the trial seat is left out of the seats held, if any
 * line ever says "N of M" with N greater than M, or if the Add-ons page and
 * the in-context offer stop drawing the same line.
 */
import "@testing-library/jest-dom/vitest";
import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { sessionRef } = vi.hoisted(() => ({
  sessionRef: {
    current: {
      data: { user: { id: "owner-A", role: "ADMIN" } },
      status: "authenticated",
    } as unknown,
  },
}));
vi.mock("next-auth/react", () => ({ useSession: () => sessionRef.current }));

import { AddonCardDeck, seatUseLine } from "../AddonCardDeck";
import { AddonOffer } from "../AddonOffer";
import { OWNER_VIEWER, withServerVerdicts } from "./server-verdicts";

describe("seatUseLine", () => {
  it("counts the free trial seat as held", () => {
    expect(seatUseLine({ purchased: 0, free: 1, used: 1 })).toBe(
      "1 of 1 seat in use (free trial seat)",
    );
    expect(seatUseLine({ purchased: 0, free: 1, used: 0 })).toBe(
      "0 of 1 seat in use (free trial seat)",
    );
  });

  it("keeps the line for paid seats unchanged", () => {
    expect(seatUseLine({ purchased: 1, free: 0, used: 1 })).toBe(
      "1 of 1 seat in use",
    );
    expect(seatUseLine({ purchased: 2, free: 0, used: 1 })).toBe(
      "1 of 2 seats in use",
    );
    expect(seatUseLine({ purchased: 3, used: 1 })).toBe("1 of 3 seats in use");
    expect(seatUseLine({ purchased: 0, free: 0, used: 0 })).toBe(
      "0 of 0 seats in use",
    );
  });

  it("says what the first purchase is for, and where to pay a declined card", () => {
    expect(seatUseLine({ purchased: 0, free: 1, used: 2, buy: 2, locked: null })).toBe(
      "1 of 1 seat in use (free trial seat), 1 more needed (your first purchase is for 2)",
    );
    expect(seatUseLine({ purchased: 0, free: 0, used: 3, buy: 3, locked: "free_ended" })).toBe("No seats held, 3 seats needed");
    expect(seatUseLine({ purchased: 0, free: 0, used: 3, buy: 3, locked: "not_paid" })).toBe(
      "No seats held, 3 seats needed. If your card was declined, pay the invoice in Subscription settings.",
    );
  });

  it("says how many seats are needed when use passes the seats held", () => {
    // Day 15 onward: the trial seat has ended and its technician is still there.
    expect(seatUseLine({ purchased: 0, free: 0, used: 1 })).toBe(
      "No seats held, 1 seat needed",
    );
    expect(seatUseLine({ purchased: 2, free: 0, used: 5 })).toBe(
      "2 of 2 seats in use, 3 more needed",
    );
    expect(seatUseLine({ purchased: 0, free: 1, used: 2 })).toBe(
      "1 of 1 seat in use (free trial seat), 1 more needed",
    );
  });

  it("never says more seats are in use than the business holds", () => {
    const offending: string[] = [];
    for (let purchased = 0; purchased <= 5; purchased++) {
      for (const free of [undefined, 0, 1]) {
        for (let used = 0; used <= 8; used++) {
          const line = seatUseLine({ purchased, free, used });
          for (const m of line.matchAll(/(\d+) of (\d+)/g)) {
            if (Number(m[1]) > Number(m[2])) {
              offending.push(
                `${JSON.stringify({ purchased, free, used })} -> ${line}`,
              );
            }
          }
        }
      }
    }
    expect(offending).toEqual([]);
  });
});

const seatPack = {
  sku: "TECHNICIAN_SEATS",
  name: "Field Technician Seat",
  description: "One seat per field technician.",
  amount: 9,
  currency: "AUD",
  interval: "month" as const,
  perSeat: true,
};

// An owner on trial, with one technician on the free trial seat: the trial
// seat's marker row is inactive, so the pack is not owned.
const trialCatalog = withServerVerdicts(
  {
    addons: [seatPack],
    owned: [] as string[],
    technicianSeats: { purchased: 0, free: 1, used: 1 },
  },
  OWNER_VIEWER,
);

function serve(reply: unknown) {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => reply,
  });
  vi.stubGlobal("fetch", fetchMock as never);
}

beforeEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("the trial seat on screen", () => {
  it("the Add-ons page card counts the free trial seat", async () => {
    serve(trialCatalog);
    render(<AddonCardDeck />);
    const card = await screen.findByTestId("addon-card-TECHNICIAN_SEATS");
    expect(
      within(card).getByText("1 of 1 seat in use (free trial seat)"),
    ).toBeInTheDocument();
    expect(within(card).queryByText(/of 0 seat/)).not.toBeInTheDocument();
  });

  it("the in-context offer draws the same line", async () => {
    serve(trialCatalog);
    render(<AddonOffer sku="TECHNICIAN_SEATS" />);
    const offer = await screen.findByTestId("addon-offer-TECHNICIAN_SEATS");
    expect(
      within(offer).getByText("1 of 1 seat in use (free trial seat)"),
    ).toBeInTheDocument();
    expect(within(offer).queryByText(/of 0 seat/)).not.toBeInTheDocument();
  });
});
