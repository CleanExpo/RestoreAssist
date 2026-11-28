// @vitest-environment jsdom
/**
 * RA-8667 — the invoice screen offers the Payments Collection pack next to an
 * invoice that is out with the client. This renders the real invoice page, so
 * the test fails if the page stops showing the offer, gives staff a live
 * control, or shows or loads it in the iOS app.
 */
import "@testing-library/jest-dom/vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ role: "ADMIN" }));

vi.mock("react-hot-toast", () => ({ default: { error: vi.fn(), success: vi.fn() } }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: { user: { id: "owner_1", role: state.role } },
    status: "authenticated",
  }),
}));

import InvoiceDetailPage from "../page";
import {
  OWNER_VIEWER,
  STAFF_VIEWER,
  withServerVerdicts,
} from "@/components/addons/__tests__/server-verdicts";
import { addonTermsLine } from "@/components/addons/AddonCardDeck";
import { ShellPlatformProvider } from "@/components/capacitor/ShellPlatformProvider";
import { OWNER_ONLY_REASON } from "@/lib/billing/addon-access";

const PAYMENTS_PACK = {
  sku: "PAYMENTS",
  name: "Payments Collection",
  description: "Record client payments against invoices via bank deposit.",
  amount: 11,
  currency: "AUD",
  interval: "month" as const,
  perSeat: false,
};

const invoice = (status: string) => ({
  id: "inv_8667",
  invoiceNumber: "INV-8667",
  status,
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
});

function serve(status: string, catalog: unknown) {
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      const url = String(input);
      urls.push(url);
      const body =
        url === "/api/invoices/inv_8667"
          ? { invoice: invoice(status) }
          : url === "/api/addons/catalog"
            ? catalog
            : { variations: [] };
      return { ok: true, status: 200, json: async () => body };
    }),
  );
  return urls;
}

const ownerCatalog = withServerVerdicts({ addons: [PAYMENTS_PACK], owned: [] as string[] }, OWNER_VIEWER);
const staffCatalog = withServerVerdicts({ addons: [PAYMENTS_PACK], owned: [] as string[] }, STAFF_VIEWER);

async function renderPage(wrap?: (node: React.ReactNode) => React.ReactNode) {
  const page = <InvoiceDetailPage params={Promise.resolve({ id: "inv_8667" })} />;
  await act(async () => {
    render(wrap ? wrap(page) : page);
  });
}

beforeEach(() => {
  state.role = "ADMIN";
  window.localStorage.clear();
});
afterEach(() => vi.unstubAllGlobals());

describe("Invoice screen Payments Collection offer", () => {
  it("RA-8667: the owner sees the pack with its price, the terms and an Add button on a sent invoice", async () => {
    serve("SENT", ownerCatalog);
    await renderPage();
    const offer = await screen.findByTestId("addon-offer-PAYMENTS");
    expect(within(offer).getByText("Payments Collection")).toBeInTheDocument();
    expect(within(offer).getByText("$11.00 a month")).toBeInTheDocument();
    expect(within(offer).getByText(addonTermsLine("AUD"))).toBeInTheDocument();
    expect(within(offer).getByRole("button", { name: /add pack/i })).toBeInTheDocument();
  });

  it("RA-8667: staff are told who to ask, with no control", async () => {
    state.role = "USER";
    serve("SENT", staffCatalog);
    await renderPage();
    const offer = await screen.findByTestId("addon-offer-PAYMENTS");
    expect(within(offer).getByText(OWNER_ONLY_REASON)).toBeInTheDocument();
    expect(within(offer).queryAllByRole("button")).toEqual([]);
    expect(within(offer).queryAllByRole("link")).toEqual([]);
  });

  it("RA-8667: a draft invoice, not yet out with the client, shows no offer", async () => {
    const urls = serve("DRAFT", ownerCatalog);
    await renderPage();
    await screen.findByText("Invoice INV-8667");
    expect(screen.queryByTestId("addon-offer-PAYMENTS")).toBeNull();
    expect(urls).not.toContain("/api/addons/catalog");
  });

  it("RA-8667: in the iOS app the invoice shows no offer and loads no catalogue", async () => {
    const urls = serve("SENT", ownerCatalog);
    await renderPage((node) => <ShellPlatformProvider isIosShell>{node}</ShellPlatformProvider>);
    await screen.findByText("Invoice INV-8667");
    await waitFor(() => expect(urls).toContain("/api/invoices/inv_8667"));
    expect(screen.queryByTestId("addon-offer-PAYMENTS")).toBeNull();
    expect(urls).not.toContain("/api/addons/catalog");
  });
});
