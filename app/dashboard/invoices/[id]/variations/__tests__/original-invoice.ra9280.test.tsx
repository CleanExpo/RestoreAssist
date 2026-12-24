/**
 * @vitest-environment jsdom
 */
/**
 * RA-9280 — GET /api/invoices/[id] answers `{ invoice }`. The page kept the
 * wrapper, so it showed $NaN and an invalid date, and with no line rates to
 * read it sent every variation at 10%, on New Zealand and GST-free invoices too.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("react-hot-toast", () => ({
  default: { success: vi.fn(), error: vi.fn() },
}));

import InvoiceVariationsPage from "../page";

const invoice = (currency: string, gstRate: number, totalIncGST: number) => ({
  id: "inv-1",
  invoiceNumber: "RA-2026-0001",
  status: "SENT",
  totalIncGST,
  customerName: "Client",
  customerEmail: "client@example.com",
  dueDate: "2027-01-14T00:00:00.000Z",
  currency,
  lineItems: [{ gstRate }],
});

async function open(original: object, variations: object[] = []) {
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => ({
    ok: true,
    json: async () =>
      url.endsWith("/variations") ? { variations } : { invoice: original },
  }));
  vi.stubGlobal("fetch", fetchMock);
  await act(async () => {
    render(<InvoiceVariationsPage params={Promise.resolve({ id: "inv-1" })} />);
  });
  await screen.findByText("RA-2026-0001");
  return fetchMock;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("invoice variations page", () => {
  it("shows the original invoice's total and due date", async () => {
    await open(invoice("AUD", 10, 11_000));
    const text = document.body.textContent ?? "";
    expect(text).toContain("$110.00");
    expect(text).toContain("14 Jan 2027");
    expect(text).not.toMatch(/NaN|Invalid/);
  });

  it.each([
    ["AUD", 10],
    ["NZD", 15],
    ["AUD", 0],
  ])("leaves the GST rate of a %s invoice at %i% to the server", async (currency, rate) => {
    const fetchMock = await open(invoice(currency, rate, 11_500));
    fireEvent.click(screen.getByRole("button", { name: /Create Variation/ }));
    expect(document.body.textContent).toContain(`Amount (${currency}, ex GST)`);
    fireEvent.change(screen.getByPlaceholderText(/Describe the reason/), {
      target: { value: "Extra room" },
    });
    fireEvent.change(screen.getByPlaceholderText("0.00"), {
      target: { value: "100" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save Variation/ }));

    const post = () =>
      fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    await waitFor(() => expect(post()).toBeDefined());
    const [line] = JSON.parse(String(post()![1]!.body)).lineItems;
    expect(line).toMatchObject({ quantity: 1, unitPrice: 100 });
    expect(line).not.toHaveProperty("gstRate");
  });
});
