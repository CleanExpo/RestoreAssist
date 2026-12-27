// @vitest-environment jsdom
/** What the edit form sends is what is on screen. */
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("react-hot-toast", () => ({ default: { error: vi.fn(), success: vi.fn() } }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

import toast from "react-hot-toast";
import EditInvoicePage from "../page";

afterEach(() => vi.unstubAllGlobals());

const invoice = {
  id: "inv_1",
  invoiceNumber: "INV-1",
  status: "DRAFT",
  updatedAt: "2026-10-03T01:00:00.000Z",
  currency: "AUD",
  invoiceDate: "2026-10-03T00:00:00.000Z",
  dueDate: "2026-10-17T00:00:00.000Z",
  clientId: "client_a",
  customerName: "Mock Customer",
  customerEmail: "mock@example.com",
  customerABN: "11 111 111 111",
  terms: null,
  footer: null,
  discountAmount: 5000,
  shippingAmount: 1000,
  lineItems: [
    { id: "l1", description: "Drying", quantity: 1, unitPrice: 20000, gstRate: 10 },
  ],
};
const clients = [
  { id: "client_a", name: "Mock Customer", email: "mock@example.com" },
  { id: "client_b", name: "Other Customer", email: "other@example.com" },
];

async function open() {
  const sent: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "PUT") sent.push(JSON.parse(String(init.body)));
      return {
        ok: true,
        status: 200,
        json: async () => (url.startsWith("/api/invoices/") ? { invoice } : { clients }),
      };
    }),
  );
  let container!: HTMLElement;
  await act(async () => {
    ({ container } = render(
      <EditInvoicePage params={Promise.resolve({ id: "inv_1" })} />,
    ));
  });
  await screen.findByDisplayValue("50.00");
  const save = () =>
    act(async () => {
      fireEvent.submit(container.querySelector("form")!);
    });
  return { sent, save };
}

it("sends an emptied discount and shipping as cleared, not left out", async () => {
  const { sent, save } = await open();
  fireEvent.change(screen.getByDisplayValue("50.00"), { target: { value: "" } });
  fireEvent.change(screen.getByDisplayValue("10.00"), { target: { value: "" } });
  await save();
  expect(sent[0]).toMatchObject({
    // So the server can refuse to replace a newer version.
    expectedUpdatedAt: "2026-10-03T01:00:00.000Z",
    discountAmount: null,
    discountPercentage: null,
    shippingAmount: null,
  });
});

it("sends each line's id, and does not fill in terms that were left empty", async () => {
  const { sent, save } = await open();
  await save();
  expect(sent[0]).toMatchObject({
    lineItems: [{ id: "l1", description: "Drying" }],
    terms: null,
    footer: null,
    customerABN: "11 111 111 111",
  });
  expect(sent[0]).not.toHaveProperty("clientId");
});

it("links the client that was picked and drops the last customer's ABN", async () => {
  const { sent, save } = await open();
  fireEvent.click(screen.getByRole("button", { name: /existing client/i }));
  fireEvent.change(screen.getByDisplayValue("Choose a client..."), {
    target: { value: "client_b" },
  });
  await save();
  expect(sent[0]).toMatchObject({
    clientId: "client_b",
    customerName: "Other Customer",
    customerABN: null,
  });
});

it("names a line that is not finished instead of leaving it out", async () => {
  const { sent, save } = await open();
  fireEvent.click(screen.getByRole("button", { name: /add (line )?item/i }));
  await save();
  expect(sent).toHaveLength(0);
  expect(toast.error).toHaveBeenLastCalledWith("Line 2 needs a description, or remove it");
});
