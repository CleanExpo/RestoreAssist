// @vitest-environment jsdom
/** What the edit form sends is what is on screen. */
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("react-hot-toast", () => ({
  default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

import toast from "react-hot-toast";
import { ANOTHER_CUSTOMER, ANSWER_FIRST } from "@/lib/invoices/former-customer";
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

async function open(changes: object = {}) {
  const sent: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "PUT") sent.push(JSON.parse(String(init.body)));
      return {
        ok: true,
        status: 200,
        json: async () => (url.startsWith("/api/invoices/") ? { invoice: { ...invoice, ...changes } } : { clients }),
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
    // None was saved, and the PDF prints this for none.
    footer: "Thank you for your business!",
    customerABN: "11 111 111 111",
    clientId: "client_a",
  });
});

const choose = (shown: string, id: string) =>
  fireEvent.change(
    screen
      .getAllByDisplayValue(shown)
      .find((field) => field.tagName === "SELECT")!,
    { target: { value: id } },
  );

it("puts the first customer's own ABN back, never the second one's", async () => {
  const { sent, save } = await open();
  choose("Mock Customer", "client_b");
  fireEvent.change(screen.getByDisplayValue("other@example.com"), {
    target: { value: "accounts@example.com" },
  });
  choose("Other Customer", "client_a");
  await save();
  expect(sent[0]).toMatchObject({
    clientId: "client_a",
    customerEmail: "mock@example.com",
    customerABN: "11 111 111 111",
  });
});

it("takes the client off when the customer is typed in by hand", async () => {
  const { sent, save } = await open();
  fireEvent.click(screen.getByRole("button", { name: /manual/i }));
  await save();
  // Another person: nothing of the client's is carried over to them.
  expect(sent).toHaveLength(0);
  const [name, email] = ["Customer Name *", "Email *"].map(
    (label) => screen.getByText(label, { selector: "label" }).nextElementSibling!,
  );
  fireEvent.change(name, { target: { value: "Someone Else" } });
  fireEvent.change(email, { target: { value: "else@example.com" } });
  await save();
  expect(sent[0]).toMatchObject({
    clientId: null,
    customerName: "Someone Else",
    customerEmail: "else@example.com",
    customerPhone: null,
    customerAddress: null,
    customerABN: null,
  });
});

it("takes the last customer's details off once the form names someone else", async () => {
  const { sent, save } = await open({ customerPhone: "07 1111" });
  fireEvent.change(screen.getByDisplayValue("mock@example.com"), { target: { value: "else@example.com" } });
  // The email alone may be a correction, so it asks before it sends the details there.
  await save();
  expect(sent).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: /^same customer/i }));
  await save();
  expect(sent[0]).toMatchObject({ clientId: "client_a", customerABN: "11 111 111 111" });
  const name = screen.getByText("Customer Name *", { selector: "label" }).nextElementSibling!;
  fireEvent.change(name, { target: { value: "Someone Else" } });
  fireEvent.change(screen.getByDisplayValue("else@example.com"), { target: { value: "new@example.com" } });
  await save();
  expect(sent).toHaveLength(1);
  expect(toast.error).toHaveBeenLastCalledWith(ANSWER_FIRST);
  fireEvent.click(screen.getByRole("button", { name: /^another customer/i }));
  expect(toast).toHaveBeenLastCalledWith(ANOTHER_CUSTOMER);
  await save();
  expect(sent[1]).toMatchObject({
    clientId: null,
    customerName: "Someone Else",
    customerPhone: null,
    customerABN: null,
  });
});

it("takes the details off when the email is a namesake's", async () => {
  const { sent, save } = await open({ customerPhone: "07 1111" });
  fireEvent.change(screen.getByDisplayValue("mock@example.com"), { target: { value: "else@example.com" } });
  await save();
  fireEvent.click(screen.getByRole("button", { name: /^another customer/i }));
  // The name was filled in too, and may not be this person's.
  await save();
  expect(sent).toHaveLength(0);
  fireEvent.change(screen.getByText("Customer Name *", { selector: "label" }).nextElementSibling!, {
    target: { value: "Mock Customer" },
  });
  await save();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ clientId: null, customerEmail: "else@example.com", customerPhone: null, customerABN: null });
});

it("still knows whose details they are after the client list was looked at", async () => {
  const { sent, save } = await open({ clientId: null, customerPhone: "07 1111" });
  fireEvent.click(screen.getByRole("button", { name: /existing client/i }));
  fireEvent.click(screen.getByRole("button", { name: /manual entry/i }));
  fireEvent.change(screen.getByDisplayValue("Mock Customer"), { target: { value: "Someone Else" } });
  fireEvent.change(screen.getByDisplayValue("mock@example.com"), { target: { value: "else@example.com" } });
  await save();
  expect(sent).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: /^another customer/i }));
  await save();
  expect(sent[0]).toMatchObject({ customerEmail: "else@example.com", customerPhone: null, customerABN: null });
});

it("leaves an emptied footer empty", async () => {
  const { sent, save } = await open();
  fireEvent.change(screen.getByDisplayValue("Thank you for your business!"), { target: { value: "" } });
  await save();
  expect(sent[0]).toMatchObject({ footer: "" });
});

it("puts back what this invoice says about a listed client, not what the list says", async () => {
  const { sent, save } = await open({ customerEmail: "billing@example.com", customerPhone: "07 1111" });
  choose("Mock Customer", "client_b");
  choose("Other Customer", "client_a");
  await save();
  expect(sent[0]).toMatchObject({
    clientId: "client_a",
    customerEmail: "billing@example.com",
    customerPhone: "07 1111",
  });
});

it("keeps a client that is not in the list of clients", async () => {
  const { sent, save } = await open({ clientId: "client_z", customerName: "Far Down" });
  await save();
  expect(sent[0]).toMatchObject({ clientId: "client_z", customerName: "Far Down" });
});

it("puts that client's own details back after another was looked at", async () => {
  const { sent, save } = await open({ clientId: "client_z", customerName: "Far Down" });
  choose("Far Down", "client_b");
  fireEvent.change(screen.getByDisplayValue("other@example.com"), {
    target: { value: "accounts@example.com" },
  });
  choose("Other Customer", "client_z");
  await save();
  expect(sent[0]).toMatchObject({
    clientId: "client_z",
    customerName: "Far Down",
    customerEmail: "mock@example.com",
  });
});

it("keeps a due date before the invoice date until one of them is changed", async () => {
  const early = {
    invoiceDate: new Date(2026, 9, 3, 12).toISOString(),
    dueDate: new Date(2026, 9, 1, 12).toISOString(),
  };
  const { sent, save } = await open(early);
  await save();
  expect(sent[0]).toMatchObject({ invoiceDate: "2026-10-03", dueDate: "2026-10-01" });
  fireEvent.change(screen.getByDisplayValue("2026-10-03"), { target: { value: "2026-10-05" } });
  await save();
  expect(sent[1]).toMatchObject({ invoiceDate: "2026-10-05", dueDate: "2026-11-04" });
});

it("links the client that was picked and drops the last customer's ABN", async () => {
  const { sent, save } = await open();
  choose("Mock Customer", "client_b");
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

it("sends an id only for a line the invoice already has", async () => {
  const { sent, save } = await open();
  fireEvent.click(screen.getByRole("button", { name: /add (line )?item/i }));
  const last = (label: string) =>
    screen.getAllByText(label, { selector: "label" }).at(-1)!.nextElementSibling as HTMLInputElement;
  fireEvent.change(last("Description *"), { target: { value: "Labour" } });
  // A price has to be typed: a line left without one is not free.
  expect(last("Unit Price ($) *").value).toBe("");
  await save();
  expect(sent).toHaveLength(0);
  fireEvent.change(last("Unit Price ($) *"), { target: { value: "0" } });
  await save();
  const lines = sent[0].lineItems as object[];
  expect(lines).toMatchObject([{ id: "l1" }, { description: "Labour", unitPrice: 0 }]);
  expect(lines[1]).not.toHaveProperty("id");
});

it("takes the details off even when one of them was corrected first", async () => {
  const { sent, save } = await open({ customerPhone: "07 1111" });
  fireEvent.change(screen.getByDisplayValue("07 1111"), { target: { value: "07 2222" } });
  const box = (label: string) => screen.getByText(label, { selector: "label" }).nextElementSibling!;
  fireEvent.change(box("Customer Name *"), { target: { value: "Someone Else" } });
  fireEvent.change(box("Email *"), { target: { value: "else@example.com" } });
  await save();
  fireEvent.click(screen.getByRole("button", { name: /^another customer/i }));
  await save();
  expect(sent.at(-1)).toMatchObject({ customerName: "Someone Else", customerPhone: null, customerABN: null });
});

it("still knows whose details they are when Manual Entry is pressed again", async () => {
  const { sent, save } = await open({ clientId: null, customerPhone: "07 1111" });
  fireEvent.click(screen.getByRole("button", { name: /manual/i }));
  expect(screen.getByDisplayValue("07 1111")).toBeInTheDocument();
  const box = (label: string) => screen.getByText(label, { selector: "label" }).nextElementSibling!;
  fireEvent.change(box("Customer Name *"), { target: { value: "Someone Else" } });
  fireEvent.change(box("Email *"), { target: { value: "else@example.com" } });
  await save();
  expect(sent).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: /^another customer/i }));
  await save();
  expect(sent[0]).toMatchObject({ customerPhone: null, customerABN: null });
});

it("asks when only the client link could be someone else's, and names nothing that isn't there", async () => {
  const { sent, save } = await open({ customerABN: null });
  fireEvent.change(screen.getByDisplayValue("mock@example.com"), { target: { value: "else@example.com" } });
  await save();
  expect(sent).toHaveLength(0);
  expect(screen.getByRole("alert")).toHaveTextContent(/linked to their client record/);
  expect(screen.getByRole("alert")).not.toHaveTextContent(/phone|address|ABN/);
  fireEvent.click(screen.getByRole("button", { name: /^same customer/i }));
  await save();
  expect(sent[0]).toMatchObject({ clientId: "client_a", customerConfirmed: true });
});

it("names only the details that are on the invoice", async () => {
  const { save } = await open({ clientId: null, customerPhone: "07 1111" });
  fireEvent.change(screen.getByDisplayValue("mock@example.com"), { target: { value: "else@example.com" } });
  await save();
  expect(screen.getByRole("alert")).toHaveTextContent("Their name, phone and ABN are on this invoice.");
  expect(screen.getByRole("alert")).not.toHaveTextContent(/client record/);
});

it.each([
  [{ originalInvoiceId: "inv_0" }, 1],
  [{}, 0],
])("lets a variation alone take money off: %j", async (changes, saves) => {
  const { sent, save } = await open(changes);
  const price = screen.getByDisplayValue("200");
  fireEvent.change(price, { target: { value: "-60" } });
  expect(price.hasAttribute("min")).toBe(saves === 0);
  await save();
  expect(sent).toHaveLength(saves);
  if (saves) expect(sent[0]).toMatchObject({ lineItems: [{ unitPrice: -6000 }] });
});
