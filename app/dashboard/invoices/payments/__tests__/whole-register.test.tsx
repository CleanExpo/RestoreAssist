// @vitest-environment jsdom
/** The register's totals and export are of every payment, not the newest page. */
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
let secondPage: () => Response | Promise<Response>;
/** Answers a tick. */
let tick: () => Promise<Response>;

beforeEach(() => {
  asked = [];
  secondPage = () => Response.json({ payments: [payment("b", "2027-01-11", 5000)], next: null, timeZone: "Australia/Brisbane" });
  // Still December here, already January where the business is.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-31T20:00:00Z") });
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") return tick();
    asked.push(url);
    return url.includes("after=")
      ? secondPage()
      : Response.json({ payments: [payment("a", "2027-01-05", 1000)], next: "2027-01-05T00:00:00.000Z_a", timeZone: "Australia/Brisbane" });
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
  secondPage = () => Response.json({ payments: [], next: null, timeZone: "Australia/Brisbane" });
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("Customer a")).toBeInTheDocument();
});

it("gives no figure while it doesn't know it", async () => {
  let give!: (page: Response) => void;
  secondPage = () => new Promise((done) => (give = done));
  render(<PaymentRegisterPage />);
  await waitFor(() => expect(asked).toHaveLength(2));
  for (const title of [/Total Received/, /^Unreconciled$/, /Avg Days/, /This Month's/]) {
    expect(screen.getAllByText(title)[0].parentElement!.parentElement).toHaveTextContent(/—$/);
  }
  expect(screen.getByRole("button", { name: /Export CSV/ })).toBeDisabled();
  await act(async () => give(Response.json({}, { status: 500 })));
  expect(await screen.findByText(/Failed to load payments/)).toBeInTheDocument();
  expect(screen.getByText(/Total Received/).parentElement!.parentElement).toHaveTextContent(/—$/);
  expect(screen.queryByText("$0.00")).toBeNull();
});

it("does not take the answer of an older server for the whole register", async () => {
  secondPage = () => Response.json({ payments: [payment("b", "2027-01-11", 5000)] });
  render(<PaymentRegisterPage />);
  expect(await screen.findByText(/Failed to load payments/)).toBeInTheDocument();
});

it("adds up each currency on its own, and exports which one each is in", async () => {
  secondPage = () =>
    Response.json({ payments: [{ ...payment("b", "2027-01-11", 5000), currency: "NZD" }], next: null, timeZone: "Australia/Brisbane" });
  let csv: Blob | undefined;
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: (blob: Blob) => ((csv = blob), "blob:x"), revokeObjectURL: () => {} }));
  render(<PaymentRegisterPage />);
  await screen.findByText("Customer b");
  const total = screen.getByText(/Total Received/).parentElement!.parentElement!;
  expect(total).toHaveTextContent("AUD $10.00");
  expect(total).toHaveTextContent("NZD $50.00");
  fireEvent.click(screen.getByRole("button", { name: /Export CSV/ }));
  const [head, ...rows] = (await csv!.text()).trim().split(/\r?\n/);
  expect(head).toMatch(/Amount"?,"?Currency/);
  expect(rows.map((row) => /AUD|NZD/.exec(row)![0]).sort()).toEqual(["AUD", "NZD"]);
});

it("waits for a tick before it exports, and then leaves it out of Unreconciled", async () => {
  let save!: () => void;
  tick = () => new Promise((done) => (save = () => done(Response.json({ payment: {} }))));
  render(<PaymentRegisterPage />);
  await screen.findByText("Customer b");
  const filter = screen.getAllByRole("combobox").find((box) => box.textContent?.includes("Unreconciled"))!;
  await act(async () => {
    fireEvent.change(filter, { target: { value: "UNRECONCILED" } });
  });
  await screen.findByText("Customer b");
  const row = screen.getByText("Customer b").closest("tr")!;
  fireEvent.click(row.querySelector("button, input[type=checkbox]")!);
  expect(screen.getByRole("button", { name: /Export CSV/ })).toBeDisabled();
  expect(screen.getByText("Customer b")).toBeInTheDocument();
  await act(async () => save());
  await waitFor(() => expect(screen.queryByText("Customer b")).toBeNull());
  expect(screen.getByText("Customer a")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /Export CSV/ })).toBeEnabled();
});
