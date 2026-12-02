// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// RA-8845: this suite exercises the Floor Plan Underlay pack as it will work
// once a fetched listing plan can be saved. Both flag exports are set to that
// state together (never one without the other); the env switch still decides.
vi.mock("@/lib/sketch/underlay-import-flag", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/lib/sketch/underlay-import-flag")>();
  return {
    ...real,
    UNDERLAY_URL_SAVE_BUILT: true,
    isUnderlayUrlImportEnabled: (
      raw: string | undefined = process.env.NEXT_PUBLIC_UNDERLAY_URL_IMPORT,
    ) => real.parseUnderlayUrlImportEnv(raw),
  };
});

const session = vi.hoisted(() => ({ role: "ADMIN" }));
// RA-8667: the add-on offer reads the signed-in account.
vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: { user: { id: "owner_1", role: session.role } },
    status: "authenticated",
  }),
}));

import { FloorPlanUnderlayLoader } from "../FloorPlanUnderlayLoader";
import { FLOORPLAN_UNDERLAY_ADDON } from "@/lib/billing/floorplan-underlay-addon";
import {
  OWNER_VIEWER,
  STAFF_VIEWER,
  withServerVerdicts,
} from "@/components/addons/__tests__/server-verdicts";
import { addonTermsLine } from "@/components/addons/AddonCardDeck";
import { ShellPlatformProvider } from "@/components/capacitor/ShellPlatformProvider";
import { OWNER_ONLY_REASON } from "@/lib/billing/addon-access";

beforeEach(() => {
  vi.restoreAllMocks();
  session.role = "ADMIN";
  window.localStorage.clear();
});

const UNDERLAY_PACK = {
  sku: FLOORPLAN_UNDERLAY_ADDON.sku,
  name: FLOORPLAN_UNDERLAY_ADDON.name,
  description: FLOORPLAN_UNDERLAY_ADDON.description,
  amount: FLOORPLAN_UNDERLAY_ADDON.amount,
  currency: FLOORPLAN_UNDERLAY_ADDON.currency,
  interval: FLOORPLAN_UNDERLAY_ADDON.interval,
  perSeat: false,
};
const catalogFor = (viewer: typeof OWNER_VIEWER) =>
  withServerVerdicts({ addons: [UNDERLAY_PACK], owned: [] as string[] }, viewer);

type Reply = { ok: boolean; status: number; headers: Headers; json: () => Promise<unknown> };
const reply = (status: number, body: unknown): Reply => ({
  ok: status < 400,
  status,
  headers: new Headers(),
  json: async () => body,
});
const unreadable = (status: number): Reply => ({
  ok: status < 400,
  status,
  headers: new Headers(),
  json: async () => {
    throw new SyntaxError("Unexpected end of JSON input");
  },
});

/**
 * The scrape answers 402 (no Floor Plan Underlay pack), the catalogue answers
 * with the server's verdict for the viewer, and checkout answers in turn.
 */
function stub(
  catalog: unknown,
  checkoutReplies: Array<() => Reply | Promise<Reply>> = [],
) {
  // RA-6848 [C2]: the 402 path is the URL scrape, which is legally gated
  // (RA-6850). Enable the flag so auto-fetch exercises that branch.
  vi.stubEnv("NEXT_PUBLIC_UNDERLAY_URL_IMPORT", "1");
  const keys: Array<string | undefined> = [];
  const urls: string[] = [];
  let n = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      if (url === "/api/addons/checkout") {
        keys.push((init?.headers as Record<string, string>)["Idempotency-Key"]);
        return checkoutReplies[n++]();
      }
      if (url === "/api/addons/catalog") return reply(200, catalog);
      return reply(402, { error: { code: "PAYMENT_REQUIRED" } });
    }),
  );
  return { keys, urls };
}

function renderLoader(wrap?: (node: React.ReactNode) => React.ReactNode) {
  const loader = (
    <FloorPlanUnderlayLoader
      defaultAddress="12 Smith St"
      inspectionId="i1"
      onApply={() => {}}
      onClear={() => {}}
      autoFetch
    />
  );
  render(wrap ? wrap(loader) : loader);
}

/**
 * RA-6922 — when the scrape returns 402 (no active Floor Plan Underlay add-on)
 * the loader offers the recurring add-on. RA-8667: the offer is the shared
 * AddonOffer, so its control comes from the server's verdict: the owner sees
 * Add, staff see who to ask, and the iOS app sees nothing.
 */
describe("FloorPlanUnderlayLoader — 402 handling (RA-6922 add-on, RA-8667 offer)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("offers the owner the recurring add-on, priced from its own SSOT, with the terms", async () => {
    stub(catalogFor(OWNER_VIEWER));
    renderLoader();
    const offer = await screen.findByTestId("addon-offer-FLOORPLAN_UNDERLAY");
    expect(within(offer).getByRole("button", { name: /add pack/i })).toBeInTheDocument();
    // Asserted against the add-on's own SSOT, not a typed figure.
    const money = new Intl.NumberFormat("en-AU", {
      style: "currency",
      currency: FLOORPLAN_UNDERLAY_ADDON.currency,
    }).format(FLOORPLAN_UNDERLAY_ADDON.amount);
    expect(within(offer).getByText(new RegExp(money.replace(/[$.]/g, (c) => `\\${c}`)))).toBeInTheDocument();
    expect(within(offer).getByText(addonTermsLine(FLOORPLAN_UNDERLAY_ADDON.currency))).toBeInTheDocument();
    // Manual upload stays open without the pack.
    expect(screen.getByText(/upload a floor plan image manually/i)).toBeInTheDocument();
  });

  it("RA-8667: a technician is told who to ask, with no control", async () => {
    session.role = "USER";
    stub(catalogFor(STAFF_VIEWER));
    renderLoader();
    const offer = await screen.findByTestId("addon-offer-FLOORPLAN_UNDERLAY");
    expect(within(offer).getByText(OWNER_ONLY_REASON)).toBeInTheDocument();
    expect(within(offer).queryAllByRole("button")).toEqual([]);
  });

  it("RA-8667: with no verdict from the server, no offer is drawn", async () => {
    const { urls } = stub({ addons: [UNDERLAY_PACK], owned: [] });
    renderLoader();
    await screen.findByText(/upload a floor plan image manually/i);
    await waitFor(() => expect(urls).toContain("/api/addons/catalog"));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId("addon-offer-FLOORPLAN_UNDERLAY")).toBeNull();
    expect(screen.queryByRole("button", { name: /add pack/i })).toBeNull();
  });

  it("RA-8667: in the iOS app the panel shows no offer and loads no catalogue", async () => {
    const { urls } = stub(catalogFor(OWNER_VIEWER));
    renderLoader((node) => <ShellPlatformProvider isIosShell>{node}</ShellPlatformProvider>);
    await screen.findByText(/upload a floor plan image manually/i);
    expect(screen.queryByTestId("addon-offer-FLOORPLAN_UNDERLAY")).toBeNull();
    expect(urls).not.toContain("/api/addons/catalog");
  });
});

/**
 * RA-8272 item 6: the Add button starts a paid subscription, so it sends an
 * Idempotency-Key and keeps it until a readable reply names an outcome. A
 * retried press after a lost or unreadable reply replays the first purchase.
 * RA-8667: the button is now the shared deck's, so this proves the floor plan
 * offer kept that guarantee when its own checkout code was removed.
 */
describe("FloorPlanUnderlayLoader upgrade checkout key (RA-8272)", () => {
  afterEach(() => vi.unstubAllEnvs());

  async function pressUpgrade() {
    const button = await screen.findByRole("button", { name: /add pack/i });
    await waitFor(() => expect(button).not.toBeDisabled());
    await act(async () => {
      fireEvent.click(button);
    });
    return button;
  }

  it("sends an Idempotency-Key and keeps it after an unreadable reply", async () => {
    const { keys } = stub(catalogFor(OWNER_VIEWER), [
      () => unreadable(200),
      () => reply(403, { error: { code: "FORBIDDEN", message: "no" } }),
    ]);
    renderLoader();
    await pressUpgrade();
    await pressUpgrade();
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toEqual(keys[0]);
  });

  it("keeps the key after a lost connection and after a 5xx", async () => {
    const { keys } = stub(catalogFor(OWNER_VIEWER), [
      () => Promise.reject(new TypeError("network")),
      () => reply(500, { error: { code: "INTERNAL", message: "boom" } }),
      () => reply(403, { error: { code: "FORBIDDEN", message: "no" } }),
    ]);
    renderLoader();
    await pressUpgrade();
    await pressUpgrade();
    await pressUpgrade();
    expect(keys).toHaveLength(3);
    expect(keys[0]).toBeTruthy();
    expect(new Set(keys).size).toBe(1);
  });

  it("a readable refusal releases the key", async () => {
    const { keys } = stub(catalogFor(OWNER_VIEWER), [
      () => reply(403, { error: { code: "FORBIDDEN", message: "no" } }),
      () => reply(403, { error: { code: "FORBIDDEN", message: "no" } }),
    ]);
    renderLoader();
    await pressUpgrade();
    expect(await screen.findByText("no")).toBeInTheDocument();
    await pressUpgrade();
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBeTruthy();
    expect(keys[1]).not.toEqual(keys[0]);
  });
});

describe("FloorPlanUnderlayLoader room suggestions (RA-8236)", () => {
  const base = { onApply: vi.fn(), onClear: vi.fn(), hasBackground: true };

  it("offers suggestions only when a bound reference is available", () => {
    const { rerender } = render(<FloorPlanUnderlayLoader {...base} />);
    expect(
      screen.queryByRole("button", { name: /suggest rooms/i }),
    ).not.toBeInTheDocument();

    rerender(
      <FloorPlanUnderlayLoader {...base} onSuggestRooms={async () => {}} />,
    );
    expect(
      screen.getByRole("button", { name: /suggest rooms/i }),
    ).toBeInTheDocument();
  });

  it("states that only page 1 is read and rooms stay unmeasured", () => {
    render(
      <FloorPlanUnderlayLoader {...base} onSuggestRooms={async () => {}} />,
    );
    expect(screen.getByText(/page 1 only/i)).toBeInTheDocument();
    expect(screen.getByText(/measure and confirm/i)).toBeInTheDocument();
  });

  it("blocks a second click while a read is running", async () => {
    let finish: () => void = () => undefined;
    const onSuggestRooms = vi.fn(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    render(
      <FloorPlanUnderlayLoader {...base} onSuggestRooms={onSuggestRooms} />,
    );
    const button = screen.getByRole("button", { name: /suggest rooms/i });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(onSuggestRooms).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    expect(button).not.toBeDisabled();
  });
});
