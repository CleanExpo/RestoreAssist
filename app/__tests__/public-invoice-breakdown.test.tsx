// @vitest-environment jsdom
/** The customer can see how the lines come to the total and the amount due. */
import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useParams: () => ({ token: "invoice-token" }) }));

import PublicInvoicePage from "@/app/invoices/public/[token]/page";

afterEach(() => vi.unstubAllGlobals());

const figure = async (label: string) =>
  (await screen.findByText(label)).nextElementSibling?.textContent;

it("names the discount, shipping and credit", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      invoice: {
        invoiceNumber: "INV-1",
        status: "SENT",
        invoiceDate: "2026-08-09T00:00:00.000Z",
        dueDate: "2026-08-23T00:00:00.000Z",
        customerName: "Mock Customer",
        customerEmail: "mock@example.com",
        subtotalExGST: 23_000,
        gstAmount: 2_300,
        totalIncGST: 25_300,
        discountCents: 2_000,
        shippingCents: 5_000,
        creditedCents: 3_000,
        amountPaid: 0,
        amountDue: 22_300,
        currency: "AUD",
        lineItems: [],
      },
    }),
  );
  render(<PublicInvoicePage />);
  // Subtotal − discount + shipping + GST is the total, less credit is due.
  expect(await figure("Subtotal (ex GST)")).toBe("$200.00");
  expect(await figure("Discount")).toBe("-$20.00");
  expect(await figure("Shipping")).toBe("$50.00");
  expect(await figure("GST")).toBe("$23.00");
  expect(await figure("Total")).toBe("$253.00");
  expect(await figure("Credit applied")).toBe("-$30.00");
  expect(await figure("Amount due")).toBe("$223.00");
});
