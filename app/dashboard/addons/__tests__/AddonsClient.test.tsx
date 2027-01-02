// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import AddonsClient from "../AddonsClient";
import { withServerVerdicts } from "@/components/addons/__tests__/server-verdicts";

// Review round 8: pending purchase keys are stored per signed-in account.
const { sessionRef } = vi.hoisted(() => ({
  sessionRef: {
    current: {
      data: { user: { id: "owner-A" } },
      status: "authenticated",
    } as unknown,
  },
}));
vi.mock("next-auth/react", () => ({ useSession: () => sessionRef.current }));

// RA-8665: every card's verdict comes from the server's own rules.
const catalog = withServerVerdicts({
  addons: [
    {
      sku: "VOICE",
      name: "Voice Notes",
      description: "Dictate field notes.",
      amount: 11,
      currency: "AUD",
      interval: "month" as const,
      perSeat: false,
    },
    {
      sku: "TECHNICIAN_SEATS",
      name: "Technician Seats",
      description: "Extra field seats.",
      amount: 9,
      currency: "AUD",
      interval: "month" as const,
      perSeat: true,
    },
  ],
  owned: ["VOICE"],
  technicianSeats: { purchased: 0, used: 1, buy: 1 },
});

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("AddonsClient", () => {
  it("renders each pack with a formatted price and an owned/active badge", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue({ ok: true, json: async () => catalog }) as never,
    );

    render(<AddonsClient />);

    await waitFor(() =>
      expect(screen.getByText("Voice Notes")).toBeInTheDocument(),
    );
    // Owned pack shows Active + Manage link, not an Add button.
    expect(screen.getByText("Active")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /manage/i })).toHaveAttribute(
      "href",
      "/dashboard/subscription",
    );
    // Per-seat pricing reads as one plain phrase on the card.
    expect(screen.getByText("$9.00 a month per seat")).toBeInTheDocument();
    // RA-8271: the page is called Field Add-Ons.
    expect(
      screen.getByRole("heading", { name: "Field Add-Ons" }),
    ).toBeInTheDocument();
    // Unowned pack shows an Add button.
    expect(
      screen.getByRole("button", { name: /add pack/i }),
    ).toBeInTheDocument();
  });

  it("posts the sku to the checkout endpoint when Add pack is clicked", async () => {
    const fetchMock = vi
      .fn()
      // first call: catalog
      .mockResolvedValueOnce({ ok: true, json: async () => catalog })
      // second call: checkout
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ url: "/pay" }),
      });
    vi.stubGlobal("fetch", fetchMock as never);
    // Prevent jsdom navigation noise.
    Object.defineProperty(window, "location", {
      value: { href: "" },
      writable: true,
    });

    render(<AddonsClient />);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /add pack/i }),
      ).toBeInTheDocument(),
    );

    fireEvent.click(screen.getByRole("button", { name: /add pack/i }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/addons/checkout",
        expect.objectContaining({
          method: "POST",
          // RA-8466: a checkout started here returns here.
          body: JSON.stringify({
            addonKey: "TECHNICIAN_SEATS",
            expectedSeats: 0,
            seatTotal: 1,
            expectedUsed: 1,
            returnTo: "addons",
          }),
        }),
      ),
    );
  });

  it("shows an error state when the catalog fails to load", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) }) as never,
    );
    render(<AddonsClient />);
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
  });

  it("J-09: an active seat pack shows seats in use and adds a seat in place", async () => {
    const seatCatalog = withServerVerdicts({
      addons: catalog.addons,
      owned: ["TECHNICIAN_SEATS"],
      technicianSeats: { purchased: 2, used: 1, buy: 1 },
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => seatCatalog })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ updated: true, seats: 3 }),
      });
    vi.stubGlobal("fetch", fetchMock as never);

    render(<AddonsClient />);
    await waitFor(() =>
      expect(screen.getByText("1 of 2 seats in use")).toBeInTheDocument(),
    );

    fireEvent.click(screen.getByRole("button", { name: /add a seat/i }));

    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "You now have 3 field technician seats",
      ),
    );
    expect(screen.getByText("1 of 3 seats in use")).toBeInTheDocument();
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe("/api/addons/checkout");
    // RA-8271: the seat count shown is sent, so the server adds a seat only to it.
    expect(JSON.parse(init.body)).toEqual({
      addonKey: "TECHNICIAN_SEATS",
      expectedSeats: 2,
      expectedUsed: 1,
      seatTotal: 3,
      returnTo: "addons",
    });
    expect(init.headers["Idempotency-Key"]).toEqual(expect.any(String));
  });
});
