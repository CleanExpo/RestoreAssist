// @vitest-environment jsdom
/**
 * RA-8667 — one pack offered on the screen where it helps. The offer draws the
 * shared card deck for one SKU, so its control is the server's verdict. These
 * tests fail if the owner stops seeing the price, terms and control, if staff
 * get a live control, if a card with no verdict or a held pack shows an offer,
 * or if the iOS app shows or loads anything.
 */
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { sessionRef } = vi.hoisted(() => ({
  sessionRef: { current: { data: null, status: "authenticated" } as unknown },
}));
vi.mock("next-auth/react", () => ({ useSession: () => sessionRef.current }));

import { AddonOffer } from "../AddonOffer";
import { addonTermsLine, cardMark } from "../AddonCardDeck";
import { OWNER_VIEWER, STAFF_VIEWER, withServerVerdicts } from "./server-verdicts";
import { ShellPlatformProvider } from "@/components/capacitor/ShellPlatformProvider";
import { OWNER_ONLY_REASON } from "@/lib/billing/addon-access";

const pack = (sku: string, name: string, perSeat = false) => ({
  sku,
  name,
  description: `${name} benefit.`,
  amount: 11,
  currency: "AUD",
  interval: "month" as const,
  perSeat,
});

const catalog = {
  addons: [
    pack("PAYMENTS", "Payments Collection"),
    pack("VOICE", "ElevenLabs Voice"),
    pack("TECHNICIAN_SEATS", "Field Technician Seat", true),
  ],
  owned: [] as string[],
  technicianSeats: { purchased: 1, used: 1, buy: 1 },
};

function serve(reply: unknown) {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => reply });
  vi.stubGlobal("fetch", fetchMock as never);
  return fetchMock;
}

function signIn(role: string) {
  sessionRef.current = { data: { user: { id: `user-${role}`, role } }, status: "authenticated" };
}

beforeEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
  signIn("ADMIN");
});

describe("AddonOffer", () => {
  it("RA-8667: the owner sees only the named pack, with its price, the terms and an Add button", async () => {
    serve(withServerVerdicts(catalog, OWNER_VIEWER));
    render(<AddonOffer sku="PAYMENTS" />);
    const offer = await screen.findByTestId("addon-offer-PAYMENTS");
    expect(within(offer).getByText("Payments Collection")).toBeInTheDocument();
    expect(within(offer).getByText("$11.00 a month")).toBeInTheDocument();
    expect(within(offer).getByText(addonTermsLine("AUD"))).toBeInTheDocument();
    expect(within(offer).getByRole("button", { name: /add pack/i })).toBeInTheDocument();
    expect(screen.queryByTestId("addon-offer-VOICE")).toBeNull();
    expect(screen.queryByTestId("addon-card-PAYMENTS")).toBeNull();
  });

  it("RA-8667: the compact offer draws no code-drawn mark (Premium Visual rule 1)", async () => {
    serve(withServerVerdicts(catalog, OWNER_VIEWER));
    render(<AddonOffer sku="PAYMENTS" />);
    const offer = await screen.findByTestId("addon-offer-PAYMENTS");
    expect(offer.textContent).not.toContain(cardMark("PAYMENTS", "Payments Collection"));
    expect(offer.querySelector("[aria-hidden]")).toBeNull();
  });

  it("RA-8667: staff see who to ask and no control at all", async () => {
    signIn("USER");
    serve(withServerVerdicts(catalog, STAFF_VIEWER));
    render(<AddonOffer sku="PAYMENTS" />);
    const offer = await screen.findByTestId("addon-offer-PAYMENTS");
    expect(within(offer).getByText(OWNER_ONLY_REASON)).toBeInTheDocument();
    expect(screen.queryAllByRole("button")).toEqual([]);
    expect(screen.queryAllByRole("link")).toEqual([]);
  });

  it("RA-8667: the control follows the server verdict, not the session role", async () => {
    // Session says ADMIN, server says staff: no button.
    signIn("ADMIN");
    serve(withServerVerdicts(catalog, STAFF_VIEWER));
    const first = render(<AddonOffer sku="PAYMENTS" />);
    await screen.findByTestId("addon-offer-PAYMENTS");
    expect(screen.queryAllByRole("button")).toEqual([]);
    first.unmount();
    // Session says USER, server says owner: the owner control shows.
    signIn("USER");
    serve(withServerVerdicts(catalog, OWNER_VIEWER));
    render(<AddonOffer sku="PAYMENTS" />);
    const offer = await screen.findByTestId("addon-offer-PAYMENTS");
    expect(within(offer).getByRole("button", { name: /add pack/i })).toBeInTheDocument();
  });

  it("RA-8667: with no verdict from the server, nothing is drawn", async () => {
    const fetchMock = serve({ ...catalog, access: undefined });
    const { container } = render(<AddonOffer sku="PAYMENTS" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/addons/catalog"));
    await new Promise((r) => setTimeout(r, 0));
    expect(container).toBeEmptyDOMElement();
  });

  it("RA-8667: a pack the business already holds is not offered again", async () => {
    const fetchMock = serve(withServerVerdicts({ ...catalog, owned: ["PAYMENTS"] }, OWNER_VIEWER));
    const { container } = render(<AddonOffer sku="PAYMENTS" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(container).toBeEmptyDOMElement();
  });

  it("RA-8667: a held seat pack offers one more seat, with seats in use", async () => {
    serve(withServerVerdicts({ ...catalog, owned: ["TECHNICIAN_SEATS"] }, OWNER_VIEWER));
    render(<AddonOffer sku="TECHNICIAN_SEATS" />);
    const offer = await screen.findByTestId("addon-offer-TECHNICIAN_SEATS");
    expect(within(offer).getByRole("button", { name: /add a seat/i })).toBeInTheDocument();
    expect(within(offer).getByText(/1 of 1 seat in use/)).toBeInTheDocument();
    expect(within(offer).getByText(addonTermsLine("AUD"))).toBeInTheDocument();
  });

  it("RA-8667: a failed catalogue load draws nothing, not an error on the host screen", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchMock as never);
    const { container } = render(<AddonOffer sku="PAYMENTS" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(container).toBeEmptyDOMElement();
  });

  it("RA-8667: in the iOS app the offer shows nothing and loads nothing", () => {
    const fetchMock = serve(withServerVerdicts(catalog, OWNER_VIEWER));
    const { container } = render(
      <ShellPlatformProvider isIosShell>
        <AddonOffer sku="PAYMENTS" />
      </ShellPlatformProvider>,
    );
    expect(container).toBeEmptyDOMElement();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("RA-8667 review round 3: a checkout reply made for the previous account opens nothing", async () => {
    const start = "http://t/dashboard/invoices/inv_1";
    const loc = { href: start, origin: "http://t" };
    vi.stubGlobal("location", loc);
    const held: Array<(r: unknown) => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) =>
        init?.method === "POST"
          ? new Promise((resolve) => held.push(resolve))
          : Promise.resolve({
              ok: true,
              status: 200,
              json: async () => withServerVerdicts(catalog, OWNER_VIEWER),
            }),
      ) as never,
    );
    try {
      const view = render(<AddonOffer sku="PAYMENTS" />);
      fireEvent.click(await screen.findByRole("button", { name: /add pack/i }));
      await waitFor(() => expect(held).toHaveLength(1));
      sessionRef.current = {
        data: { user: { id: "user-OTHER-OWNER", role: "ADMIN" } },
        status: "authenticated",
      };
      view.rerender(<AddonOffer sku="PAYMENTS" />);
      held[0]({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ sessionId: "cs_a", url: "https://stripe.test/checkout-a" }),
      });
      await new Promise((r) => setTimeout(r, 0));
      expect(loc.href).toBe(start);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
