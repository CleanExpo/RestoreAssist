// @vitest-environment jsdom
/**
 * RA-8667 item 2: with "Preview as customer" on, all five add-on surfaces draw
 * the customer's Add button, and pressing one says it is a preview and sends
 * nothing. The real screens are rendered, and the verdicts are the ones the
 * server makes (previewAccess). Each surface also has a positive control: the
 * same screen with a real owner's verdicts does send the checkout.
 */
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// RA-8845: this suite exercises the Floor Plan Underlay pack as it will work
// once a fetched listing plan can be saved. Both flag exports are set to that
// state together (never one without the other); the env switch still decides.
vi.mock("@/lib/sketch/underlay-import-flag", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/lib/sketch/underlay-import-flag")>();
  return {
    ...real,
    UNDERLAY_URL_SAVE_BUILT: true,
    isUnderlayUrlImportEnabled: () =>
      real.parseUnderlayUrlImportEnv(
        process.env.NEXT_PUBLIC_UNDERLAY_URL_IMPORT,
      ),
  };
});

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: { user: { id: "founder-1", role: "ADMIN" } },
    status: "authenticated",
  }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/dashboard",
  notFound: vi.fn(),
  redirect: vi.fn(),
}));
vi.mock("react-hot-toast", () => ({ default: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/components/dashboard/TechLicenceBanner", () => ({ TechLicenceBanner: () => null }));
vi.mock("@/components/dashboard/InboundJobAlert", () => ({ InboundJobAlert: () => null }));
vi.mock("@/components/onboarding/BasicReportWithoutKeyCta", () => ({
  BasicReportWithoutKeyCta: () => null,
}));
vi.mock("@/components/SessionMetadataCard", () => ({ EvaluatorScoreBadge: () => null }));
vi.mock("@/app/dashboard/team/components/TeamActivityFeed", () => ({ default: () => null }));

import AddonsClient from "@/app/dashboard/addons/AddonsClient";
import InvoiceDetailPage from "@/app/dashboard/invoices/[id]/page";
import DashboardPage from "@/app/dashboard/page";
import TeamPage from "@/app/dashboard/team/page";
import { ADDON_PRICE_TERMS, addonTermsLine } from "@/components/addons/AddonCardDeck";
import { OWNER_VIEWER, withServerVerdicts } from "@/components/addons/__tests__/server-verdicts";
import { FloorPlanUnderlayLoader } from "@/components/sketch/FloorPlanUnderlayLoader";
import { PREVIEW_CONTROL_LABEL, PREVIEW_CONTROL_NOTICE } from "@/lib/billing/addon-access";
import { previewAccess } from "@/lib/billing/addon-preview";
import { RECURRING_ADDONS } from "@/lib/billing/addon-registry";

const addons = Object.values(RECURRING_ADDONS).map((a) => ({
  sku: a.sku as string,
  name: a.name,
  description: a.description,
  amount: a.amount,
  currency: a.currency,
  interval: a.interval,
  perSeat: a.perSeat ?? false,
}));
const previewCatalog = () => ({
  addons,
  owned: [],
  technicianSeats: { purchased: 0, free: 0, used: 0, buy: 1 },
  access: Object.fromEntries(addons.map((a) => [a.sku, previewAccess(a)])),
  previewSwitch: { on: true },
});
const ownerCatalog = () => ({
  ...withServerVerdicts({ addons, owned: [] as string[] }, OWNER_VIEWER),
  technicianSeats: { purchased: 0, free: 0, used: 0, buy: 1 },
});

const invoice = {
  id: "inv_1",
  invoiceNumber: "INV-1",
  status: "SENT",
  invoiceDate: "2026-11-03T00:00:00.000Z",
  dueDate: "2026-11-17T00:00:00.000Z",
  customerName: "Mock Customer",
  customerEmail: "mock@example.com",
  subtotalExGST: 10000,
  gstAmount: 1000,
  totalIncGST: 11000,
  amountPaid: 0,
  amountDue: 11000,
  currency: "AUD",
  lineItems: [],
  payments: [],
  auditLogs: [],
};

let calls: string[] = [];
const reply = (status: number, body: unknown) => ({
  ok: status < 400,
  status,
  headers: new Headers(),
  json: async () => body,
});
function serve(catalog: unknown) {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      const call = `${init?.method ?? "GET"} ${url}`;
      calls.push(call);
      if (url === "/api/addons/catalog") return reply(200, catalog);
      if (url === "/api/invoices/inv_1") return reply(200, { invoice });
      if (url.startsWith("/api/properties/scrape")) {
        return reply(402, { error: "add-on required", code: "ADDON_REQUIRED" });
      }
      if (url === "/api/team/members") return reply(200, { members: [], seatOrder: { held: 0, used: 0, buy: 1, buyForInvite: 1 } });
      if (call === "POST /api/team/invites") {
        return reply(402, { error: { code: "PAYMENT_REQUIRED", message: "full" } });
      }
      if (url === "/api/team/invites") return reply(200, { invites: [] });
      if (url === "/api/addons/checkout") {
        return reply(402, { error: { code: "PAYMENT_REQUIRED", message: "no" } });
      }
      return reply(200, { variations: [], reports: [], data: [] });
    }),
  );
}
const CHECKOUT = "POST /api/addons/checkout";
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));

type Surface = {
  name: string;
  screen: () => ReactElement;
  /** Gets the screen to where its offer shows, and returns that area. */
  open: () => Promise<HTMLElement>;
  skus: readonly string[];
  button: RegExp;
};
const byId = (id: string) => () => screen.findByTestId(id);

const SURFACES: Surface[] = [
  {
    name: "Add-Ons page",
    screen: () => <AddonsClient />,
    open: () => screen.findByRole("list", { name: "Field Add-Ons" }),
    skus: addons.map((a) => a.sku),
    button: /add pack/i,
  },
  {
    name: "dashboard home section",
    screen: () => <DashboardPage />,
    open: () => screen.findByRole("list", { name: "Field Add-Ons" }),
    skus: addons.map((a) => a.sku),
    button: /add pack/i,
  },
  {
    name: "invoice offer",
    screen: () => <InvoiceDetailPage params={Promise.resolve({ id: "inv_1" })} />,
    open: byId("addon-offer-PAYMENTS"),
    skus: ["PAYMENTS"],
    button: /add pack/i,
  },
  {
    name: "Team page offer",
    screen: () => <TeamPage />,
    open: byId("addon-offer-TECHNICIAN_SEATS"),
    skus: ["TECHNICIAN_SEATS"],
    button: /add pack/i,
  },
  {
    name: "floor plan offer",
    screen: () => (
      <FloorPlanUnderlayLoader
        defaultAddress="12 Smith St"
        inspectionId="i1"
        onApply={() => {}}
        onClear={() => {}}
        autoFetch
      />
    ),
    open: byId("addon-offer-FLOORPLAN_UNDERLAY"),
    skus: ["FLOORPLAN_UNDERLAY"],
    button: /add pack/i,
  },
  {
    name: "Team page seat panel (invite form at the seat limit)",
    screen: () => <TeamPage />,
    open: async () => {
      fireEvent.click(await screen.findByRole("button", { name: /invite/i }));
      fireEvent.change(await screen.findByPlaceholderText("colleague@example.com"), {
        target: { value: "tech@example.com" },
      });
      fireEvent.click(screen.getByRole("button", { name: /send invitation/i }));
      const panel = await screen.findByRole("region", { name: "Technician seat needed" });
      await within(panel).findByRole("button", { name: /buy a seat/i });
      return panel;
    },
    skus: ["TECHNICIAN_SEATS"],
    button: /buy a seat/i,
  },
];

const realLocation = window.location;
const moved = vi.fn();

beforeEach(() => {
  window.localStorage.clear();
  moved.mockReset();
  vi.stubEnv("NEXT_PUBLIC_UNDERLAY_URL_IMPORT", "1");
  Object.defineProperty(window, "location", {
    configurable: true,
    value: {
      ...realLocation,
      pathname: "/dashboard",
      search: "",
      origin: "http://localhost",
      get href() {
        return "http://localhost/dashboard";
      },
      set href(url: string) {
        moved(url);
      },
      assign: moved,
      replace: moved,
      reload: moved,
    },
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  Object.defineProperty(window, "location", { configurable: true, value: realLocation });
});

async function show(surface: Surface) {
  await act(async () => void render(surface.screen()));
  const area = await surface.open();
  await settle();
  return area;
}

describe.each(SURFACES)("$name", (surface) => {
  it("draws the customer's Add button, price and terms, and says preview beside it", async () => {
    serve(previewCatalog());
    const area = await show(surface);
    const buttons = within(area).getAllByRole("button", { name: surface.button });
    expect(buttons).toHaveLength(surface.skus.length);
    for (const b of buttons) expect(b).toBeEnabled();
    expect(within(area).getAllByText(PREVIEW_CONTROL_LABEL)).toHaveLength(surface.skus.length);
    expect(area.textContent).toContain(addonTermsLine("AUD"));
    for (const sku of surface.skus) {
      const price = addons.find((a) => a.sku === sku)?.amount;
      expect(area.textContent).toContain(`$${price}`);
    }
    if (surface.name.startsWith("Team page seat panel")) {
      expect(area.textContent).toContain(ADDON_PRICE_TERMS);
    }
  });

  it("pressing it says it is a preview, sends no request, stores nothing and opens nothing", async () => {
    serve(previewCatalog());
    const area = await show(surface);
    const before = [...calls];
    const stored = JSON.stringify({ ...window.localStorage });
    const buttons = within(area).getAllByRole("button", { name: surface.button });
    for (const b of buttons) {
      fireEvent.click(b);
      fireEvent.click(b);
    }
    await settle();
    expect(within(area).getAllByText(PREVIEW_CONTROL_NOTICE)).toHaveLength(buttons.length);
    expect(calls).toEqual(before);
    expect(calls.filter((c) => /checkout|portal|refresh/.test(c))).toEqual([]);
    expect(JSON.stringify({ ...window.localStorage })).toBe(stored);
    expect(moved).not.toHaveBeenCalled();
  });

  it("positive control: the same screen with a real owner's verdicts sends the checkout", async () => {
    serve(ownerCatalog());
    const area = await show(surface);
    expect(within(area).queryByText(PREVIEW_CONTROL_LABEL)).toBeNull();
    fireEvent.click(within(area).getAllByRole("button", { name: surface.button })[0]);
    await waitFor(() => expect(calls).toContain(CHECKOUT));
  });
});

it("all five surfaces the founder checks are covered", () => {
  expect(SURFACES.slice(0, 5).map((s) => s.name)).toEqual([
    "Add-Ons page",
    "dashboard home section",
    "invoice offer",
    "Team page offer",
    "floor plan offer",
  ]);
});
