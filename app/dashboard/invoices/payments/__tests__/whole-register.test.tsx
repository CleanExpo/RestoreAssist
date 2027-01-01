// @vitest-environment jsdom
/** The register's totals and export are of every payment, not the newest page. */
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("react-hot-toast", () => ({ default: { error: vi.fn() } }));

import PaymentRegisterPage from "../page";

const payment = (id: string, paymentDate: string, amount: number) => ({
  id,
  paymentDate: `${paymentDate}T00:00:00.000Z`,
  paymentMethod: "CASH",
  reference: null,
  amount,
  reconciled: false,
  reconciledAt: null,
  externalProvider: null,
  invoice: {
    id: `inv_${id}`,
    invoiceNumber: `INV-${id}`,
    invoiceDate: "2027-01-01T00:00:00.000Z",
    customerName: `Customer ${id}`,
  },
});

let asked: string[];
let secondPage: () => Response;

beforeEach(() => {
  asked = [];
  secondPage = () => Response.json({ payments: [payment("b", "2027-01-11", 5000)], next: null });
  // Still December here, already January where the business is.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-31T20:00:00Z") });
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === "/api/gst-treatment") {
      return Response.json({ data: { country: "AU", timezone: "Australia/Brisbane" } });
    }
    asked.push(url);
    return url.includes("after=")
      ? secondPage()
      : Response.json({ payments: [payment("a", "2027-01-05", 1000)], next: "2027-01-05T00:00:00.000Z_a" });
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("adds up every page, by the business's month and the name on the invoice", async () => {
  render(<PaymentRegisterPage />);
  expect(await screen.findByText("Customer b")).toBeInTheDocument();
  expect(screen.getByText("Customer a")).toBeInTheDocument();
  expect(screen.getByText("11/01/2027")).toBeInTheDocument();
  await waitFor(() => expect(screen.getByText("$60.00")).toBeInTheDocument());
  // Four days and ten days from the invoice.
  expect(screen.getByText("7")).toBeInTheDocument();
  expect(asked).toHaveLength(2);
});

it("shows no part of the register as all of it when a page fails", async () => {
  secondPage = () => Response.json({}, { status: 500 });
  render(<PaymentRegisterPage />);
  expect(await screen.findByText(/Failed to load payments/)).toBeInTheDocument();
  expect(screen.queryByText("Customer a")).toBeNull();
  secondPage = () => Response.json({ payments: [], next: null });
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("Customer a")).toBeInTheDocument();
});
