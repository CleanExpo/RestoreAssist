// @vitest-environment jsdom
/**
 * RA-8667 — the Team page offers the technician seat pack where the team is
 * managed. This renders the real Team page, so the test fails if the page
 * stops showing the offer, gives staff a live control, or shows or loads it in
 * the iOS app.
 */
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  role: "ADMIN",
  iosShell: false as boolean | null,
}));

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: { user: { id: "owner_1", role: state.role } },
    status: "authenticated",
  }),
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("react-hot-toast", () => ({
  default: { error: vi.fn(), success: vi.fn() },
}));
vi.mock("../components/TeamActivityFeed", () => ({ default: () => null }));
vi.mock("@/components/capacitor/ShellPlatformProvider", () => ({
  useServerIosShell: () => state.iosShell,
}));

import TeamPage from "../page";
import {
  OWNER_VIEWER,
  STAFF_VIEWER,
  withServerVerdicts,
} from "@/components/addons/__tests__/server-verdicts";
import { addonTermsLine } from "@/components/addons/AddonCardDeck";
import { OWNER_ONLY_REASON } from "@/lib/billing/addon-access";

const SEAT_PACK = {
  sku: "TECHNICIAN_SEATS",
  name: "Field Technician Seat",
  description: "One more field technician.",
  amount: 11,
  currency: "AUD",
  interval: "month" as const,
  perSeat: true,
};
const json = (status: number, body: unknown) => ({
  ok: status < 400,
  status,
  json: async () => body,
});

function serve(catalog: unknown, extra: Record<string, unknown> = {}) {
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      const key = init?.method === "POST" ? `POST ${url}` : url;
      if (key in extra) return extra[key];
      if (url === "/api/addons/catalog") return json(200, catalog);
      if (url === "/api/team/members") return json(200, { members: [] });
      if (url === "/api/team/invites") return json(200, { invites: [] });
      return json(200, {});
    }),
  );
  return urls;
}

const ownerCatalog = withServerVerdicts({ addons: [SEAT_PACK], owned: [] as string[] }, OWNER_VIEWER);
const staffCatalog = withServerVerdicts({ addons: [SEAT_PACK], owned: [] as string[] }, STAFF_VIEWER);

describe("Team page technician seat offer", () => {
  beforeEach(() => {
    state.role = "ADMIN";
    state.iosShell = false;
    window.localStorage.clear();
    vi.clearAllMocks();
  });
  afterEach(() => cleanup());

  it("RA-8667: the owner sees the seat pack with its price, the terms and an Add button", async () => {
    serve(ownerCatalog);
    render(<TeamPage />);
    const offer = await screen.findByTestId("addon-offer-TECHNICIAN_SEATS");
    expect(within(offer).getByText("Field Technician Seat")).toBeInTheDocument();
    expect(within(offer).getByText("$11.00 a month per seat")).toBeInTheDocument();
    expect(within(offer).getByText(addonTermsLine("AUD"))).toBeInTheDocument();
    expect(within(offer).getByRole("button", { name: /add pack/i })).toBeInTheDocument();
  });

  it("RA-8667: a manager is told who to ask, with no control", async () => {
    state.role = "MANAGER";
    serve(staffCatalog);
    render(<TeamPage />);
    const offer = await screen.findByTestId("addon-offer-TECHNICIAN_SEATS");
    expect(within(offer).getByText(OWNER_ONLY_REASON)).toBeInTheDocument();
    expect(within(offer).queryAllByRole("button")).toEqual([]);
    expect(within(offer).queryAllByRole("link")).toEqual([]);
  });

  it("RA-8667: once the invite form hits the seat limit, only the seat panel offers the seat", async () => {
    serve(ownerCatalog, {
      "POST /api/team/invites": json(402, { error: { code: "PAYMENT_REQUIRED", message: "full" } }),
    });
    render(<TeamPage />);
    await screen.findByTestId("addon-offer-TECHNICIAN_SEATS");
    fireEvent.click(await screen.findByRole("button", { name: /invite/i }));
    fireEvent.change(await screen.findByPlaceholderText("colleague@example.com"), {
      target: { value: "tech@example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: /send invitation/i }));
    await screen.findByRole("region", { name: "Technician seat needed" });
    await waitFor(() =>
      expect(screen.queryByTestId("addon-offer-TECHNICIAN_SEATS")).toBeNull(),
    );
  });

  it("RA-8667: in the iOS shell the Team page shows no offer and loads no catalogue", async () => {
    state.iosShell = true;
    const urls = serve(ownerCatalog);
    render(<TeamPage />);
    await waitFor(() => expect(urls).toContain("/api/team/members"));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId("addon-offer-TECHNICIAN_SEATS")).toBeNull();
    expect(urls).not.toContain("/api/addons/catalog");
  });
});
