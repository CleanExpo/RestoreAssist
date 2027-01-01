// @vitest-environment jsdom
/** Totals are of one currency, and the page says which it left out. */
import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { inOneCurrency } from "@/lib/invoices/in-one-currency";
import InvoiceAnalyticsPage from "../page";

afterEach(() => vi.unstubAllGlobals());

it("says so only when there are others", async () => {
  expect(inOneCurrency({ currency: "AUD", otherCurrencies: [] })).toBeNull();
  expect(inOneCurrency(undefined)).toBeNull();
  vi.stubGlobal("fetch", async () =>
    Response.json({
      stats: { totalRevenue: 1000, outstanding: 0, overdue: 0, paidThisMonth: 0, draftTotal: 0 },
      monthlyRevenue: [{ month: "2027-01", revenue: 1000, count: 1 }],
      statusCounts: {},
      topClients: [],
      ageing: [],
      currency: "AUD",
      otherCurrencies: ["NZD"],
      invoices: [],
    }),
  );
  render(<InvoiceAnalyticsPage />);
  expect(await screen.findByText(/totals are in AUD.*in NZD are not counted/)).toBeInTheDocument();
});
