// @vitest-environment jsdom
/** Emptying the discount and shipping boxes on a draft must reach the server. */
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("react-hot-toast", () => ({ default: { error: vi.fn(), success: vi.fn() } }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

import EditInvoicePage from "../page";

afterEach(() => vi.unstubAllGlobals());

it("sends an emptied discount and shipping as cleared, not left out", async () => {
  const sent: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "PUT") sent.push(JSON.parse(String(init.body)));
      const body = url.startsWith("/api/invoices/")
        ? {
            invoice: {
              id: "inv_1",
              invoiceNumber: "INV-1",
              status: "DRAFT",
              updatedAt: "2026-10-03T01:00:00.000Z",
              currency: "AUD",
              invoiceDate: "2026-10-03T00:00:00.000Z",
              dueDate: "2026-10-17T00:00:00.000Z",
              customerName: "Mock Customer",
              customerEmail: "mock@example.com",
              discountAmount: 5000,
              shippingAmount: 1000,
              lineItems: [
                { id: "l1", description: "Drying", quantity: 1, unitPrice: 20000, gstRate: 10 },
              ],
            },
          }
        : { clients: [] };
      return { ok: true, status: 200, json: async () => body };
    }),
  );
  let container!: HTMLElement;
  await act(async () => {
    ({ container } = render(
      <EditInvoicePage params={Promise.resolve({ id: "inv_1" })} />,
    ));
  });
  fireEvent.change(await screen.findByDisplayValue("50.00"), { target: { value: "" } });
  fireEvent.change(screen.getByDisplayValue("10.00"), { target: { value: "" } });
  await act(async () => {
    fireEvent.submit(container.querySelector("form")!);
  });
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toMatchObject({
    // So the server can refuse to replace a newer version.
    expectedUpdatedAt: "2026-10-03T01:00:00.000Z",
    discountAmount: null,
    discountPercentage: null,
    shippingAmount: null,
  });
});
