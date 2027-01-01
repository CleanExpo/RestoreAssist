// @vitest-environment jsdom
/** Pressing Create again after a lost answer makes one invoice, for one customer. */
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

const push = vi.hoisted(() => vi.fn());
const address = vi.hoisted(() => ({ query: "", params: new URLSearchParams() }));
vi.mock("react-hot-toast", () => ({
  default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { id: "owner_1" } }, status: "authenticated" }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh: vi.fn() }),
  // The same object until the address changes, as in the browser.
  useSearchParams: () => {
    if (address.params.toString() !== address.query) address.params = new URLSearchParams(address.query);
    return address.params;
  },
}));

import toast from "react-hot-toast";
import { CHECK_LAST_INVOICE, NOT_KEPT, NOT_SIGNED_IN, postInvoiceOnce } from "@/lib/invoices/post-invoice-once";
import { ANOTHER_CUSTOMER, ANSWER_FIRST } from "@/lib/invoices/former-customer";
import NewInvoicePage from "../page";

let timezone: string | null;
let sent: Array<{ key: string | null; body: Record<string, unknown> }>;
let answers: Array<() => Response | Promise<Response>>;
/** Gives the job's own client, once called. */
let jobAnswers: () => void;
/** Holds back the list of clients until it is called. */
let clientsWait: Promise<void> | null;
/** Holds back the business's own country and zone. */
let zoneWait: Promise<void> | null;
const made = () => Response.json({ invoice: { id: "inv_1" } }, { status: 201 });
const lost = () => {
  throw new TypeError("Failed to fetch");
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  address.query = "";
  timezone = null;
  clientsWait = null;
  zoneWait = null;
  vi.spyOn(console, "error").mockImplementation(() => {});
  sent = [];
  answers = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/gst-treatment") await zoneWait;
    if (url === "/api/gst-treatment") return Response.json({ data: timezone ? { country: "NZ", timezone } : { country: "AU" } });
    if (url.startsWith("/api/inspections/")) {
      await new Promise<void>((answer) => (jobAnswers = answer));
      return Response.json({ inspection: { clientId: "client_a" } });
    }
    if (init?.method !== "POST") {
      await clientsWait;
      return Response.json({
        clients: [
          { id: "client_a", name: "Mock Client", email: "a@example.com", phone: "07 1", address: "1 Example St" },
        ],
      });
    }
    sent.push({
      key: new Headers(init.headers).get("Idempotency-Key"),
      body: JSON.parse(String(init.body)),
    });
    return (answers.shift() ?? made)();
  });
});

const field = (label: string) =>
  screen.getByText(label, { selector: "label" }).nextElementSibling as HTMLInputElement;
const type = (label: string, value: string) =>
  fireEvent.change(field(label), { target: { value } });

async function open() {
  let container!: HTMLElement;
  await act(async () => {
    ({ container } = render(<NewInvoicePage />));
  });
  type("Description *", "Drying");
  type("Unit Price ($) *", "200");
  return async () => {
    await act(async () => {
      fireEvent.submit(container.querySelector("form")!);
    });
    // Cancel is locked for as long as the invoice is being made.
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled());
  };
}

it("sends the same request under the same key until it is answered", async () => {
  const create = await open();
  type("Customer Name *", "Jo Mock");
  type("Email *", "jo@example.com");
  answers = [lost, () => Response.json({ error: "stopped" }, { status: 500 })];
  await create();
  await create();
  await create();
  expect(sent).toHaveLength(3);
  expect(sent[0].key).toBeTruthy();
  expect(sent[1]).toEqual(sent[0]);
  expect(sent[2]).toEqual(sent[0]);
  expect(push).toHaveBeenCalledWith("/dashboard/invoices/inv_1");
});

it("asks the person to look first when the details changed after a lost answer", async () => {
  const create = await open();
  type("Customer Name *", "Jo Mock");
  type("Email *", "jo@example.com");
  answers = [lost];
  await create();
  type("Email *", "jo.mock@example.com");
  // The name was for the last address, so whose it is gets asked first.
  await create();
  expect(toast.error).toHaveBeenLastCalledWith(ANSWER_FIRST);
  fireEvent.click(screen.getByRole("button", { name: /^same customer/i }));
  await create();
  expect(sent).toHaveLength(1);
  expect(toast.error).toHaveBeenLastCalledWith(CHECK_LAST_INVOICE);
  await create();
  expect(sent).toHaveLength(2);
  expect(sent[1].key).not.toBe(sent[0].key);
});

it.each([
  ["cut off", () => new Response('{"invoice":{"id":', { status: 201 })],
  ["without an invoice", () => Response.json({}, { status: 201 })],
])("does not take an answer %s for a new invoice", async (_name, answer) => {
  const create = await open();
  type("Customer Name *", "Jo Mock");
  type("Email *", "jo@example.com");
  answers = [answer];
  await create();
  expect(push).not.toHaveBeenCalled();
  expect(toast.success).not.toHaveBeenCalled();
  await create();
  expect(sent[1]).toEqual(sent[0]);
  expect(push).toHaveBeenCalledWith("/dashboard/invoices/inv_1");
});

it("sends the same key after a reload, and after going back to the same details", async () => {
  let create = await open();
  type("Customer Name *", "Jo Mock");
  type("Email *", "jo@example.com");
  answers = [lost, lost, lost];
  await create();
  cleanup();
  create = await open();
  type("Customer Name *", "Jo Mock");
  type("Email *", "jo@example.com");
  await create();
  type("Email *", "jo.mock@example.com");
  await create();
  type("Email *", "jo@example.com");
  await create();
  expect(sent).toHaveLength(3);
  expect(new Set(sent.map(({ key }) => key)).size).toBe(1);
  // What is kept says nothing about the customer.
  expect(JSON.stringify({ ...localStorage })).not.toMatch(/jo/i);
});

it("uses a new key after the server refused what was typed", async () => {
  const create = await open();
  type("Customer Name *", "Jo Mock");
  type("Email *", "jo@example.com");
  answers = [() => Response.json({ error: { message: "No" } }, { status: 400 })];
  await create();
  type("Email *", "jo.mock@example.com");
  // The name was for the last address, so whose it is gets asked first.
  await create();
  expect(toast.error).toHaveBeenLastCalledWith(ANSWER_FIRST);
  fireEvent.click(screen.getByRole("button", { name: /^same customer/i }));
  await create();
  expect(sent).toHaveLength(2);
  expect(sent[1].key).not.toBe(sent[0].key);
});

it("carries nothing of a client over to someone typed in by hand", async () => {
  const create = await open();
  fireEvent.click(screen.getByRole("button", { name: /existing client/i }));
  type("Select Client *", "client_a");
  expect(field("Address").value).toBe("1 Example St");
  type("ABN", "11 111 111 111");
  fireEvent.click(screen.getByRole("button", { name: /manual entry/i }));
  type("Customer Name *", "Someone Else");
  type("Email *", "else@example.com");
  await create();
  expect(sent[0].body).toMatchObject({
    customerName: "Someone Else",
    customerPhone: null,
    customerAddress: null,
    customerABN: null,
  });
  expect(sent[0].body).not.toHaveProperty("clientId");
});

it("makes no second invoice when Create is pressed again before the page has gone", async () => {
  const create = await open();
  type("Customer Name *", "Jo Mock");
  type("Email *", "jo@example.com");
  await create();
  await create();
  expect(sent).toHaveLength(1);
});

it("tells every form that sent it, and takes the same details for another invoice after that", async () => {
  const fill = () => {
    type("Customer Name *", "Jo Mock");
    type("Email *", "jo@example.com");
  };
  // Two tabs send the same invoice, and neither is answered.
  answers = [lost, lost];
  let create = await open();
  fill();
  await create();
  const firstTab = { ...sessionStorage };
  cleanup();
  sessionStorage.clear();
  create = await open();
  fill();
  await create();
  // The second hears that it was made. The first then asks about the same one.
  await create();
  cleanup();
  sessionStorage.clear();
  for (const [name, value] of Object.entries(firstTab)) sessionStorage.setItem(name, value);
  create = await open();
  fill();
  await create();
  expect(sent).toHaveLength(4);
  expect(new Set(sent.map(({ key }) => key)).size).toBe(1);
  // Both know. The next one with the same details is another invoice.
  cleanup();
  create = await open();
  fill();
  await create();
  expect(sent[4].key).not.toBe(sent[0].key);
});

it("does not put the job's client over someone typed in while the job was loading", async () => {
  address.query = "inspectionId=job_1";
  const create = await open();
  type("Customer Name *", "Jo Mock");
  type("Email *", "jo@example.com");
  await act(async () => jobAnswers());
  await create();
  expect(sent[0].body).toMatchObject({ customerName: "Jo Mock", customerEmail: "jo@example.com" });
  expect(sent[0].body).not.toHaveProperty("clientId");
});

it.each([
  ["a phone number", { Phone: "07 9999" }],
  ["a name and an address", { "Customer Name *": "Jo Mock", Address: "9 Mock St" }],
  ["an email and an address", { "Email *": "jo@example.com", Address: "9 Mock St" }],
])("mixes nothing of the link's client with %s typed before the list came", async (_name, details) => {
  address.query = "clientId=client_a";
  let listComes!: () => void;
  clientsWait = new Promise((done) => (listComes = done));
  const create = await open();
  for (const [label, value] of Object.entries(details)) type(label, value);
  await act(async () => listComes());
  for (const label of ["Customer Name *", "Email *", "Phone", "Address"]) {
    expect(field(label).value).toBe((details as Record<string, string>)[label] ?? "");
  }
  expect(toast).toHaveBeenLastCalledWith(expect.stringMatching(/Mock Client's details were not filled in/), expect.anything());
  type("Customer Name *", "Jo Mock");
  type("Email *", "jo@example.com");
  await create();
  expect(sent[0].body).not.toHaveProperty("clientId");
});

it("fills in the client a link named when nothing was typed", async () => {
  address.query = "clientId=client_a&customerName=Mock";
  const create = await open();
  await create();
  expect(sent[0].body).toMatchObject({ clientId: "client_a", customerName: "Mock Client", customerAddress: "1 Example St" });
});

it("asks whose address it is when the customer a link filled in is typed over", async () => {
  address.query = "customerName=Mock+A&customerEmail=a%40example.com";
  const create = await open();
  type("Address", "1 Example St");
  fireEvent.blur(field("Address"));
  type("Customer Name *", "Jo Mock");
  type("Email *", "jo@example.com");
  // Typed for the new customer, so it is theirs.
  type("Phone", "07 9999");
  await create();
  expect(sent).toHaveLength(0);
  expect(toast.error).toHaveBeenLastCalledWith(ANSWER_FIRST);
  fireEvent.click(screen.getByRole("button", { name: /^another customer/i }));
  await create();
  expect(sent[0].body).toMatchObject({ customerName: "Jo Mock", customerPhone: "07 9999", customerAddress: null });
});

it("dates the invoice by the business's own day until another is chosen", async () => {
  timezone = "Pacific/Auckland";
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-31T11:30:00Z") });
  try {
    const create = await open();
    type("Customer Name *", "Jo Mock");
    type("Email *", "jo@example.com");
    await create();
    expect(sent[0].body).toMatchObject({ invoiceDate: "2027-01-01", dueDate: "2027-01-31" });
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a due date that was typed before the business's day was known", async () => {
  timezone = "Pacific/Auckland";
  // The day here isn't the day there, so the form's own dates will move.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-31T11:30:00Z") });
  try {
    let known!: () => void;
    zoneWait = new Promise((done) => (known = done));
    const create = await open();
    type("Customer Name *", "Jo Mock");
    type("Email *", "jo@example.com");
    type("Due Date *", "2099-02-03");
    await act(async () => known());
    await create();
    expect(sent[0].body).toMatchObject({ invoiceDate: "2027-01-01", dueDate: "2099-02-03" });
  } finally {
    vi.useRealTimers();
  }
});

it("gives a tab that was duplicated the invoice the other one made", async () => {
  const fill = () => {
    type("Customer Name *", "Jo Mock");
    type("Email *", "jo@example.com");
  };
  answers = [lost];
  let create = await open();
  fill();
  await create();
  const copied = { ...sessionStorage };
  await create();
  // The other tab is the same form, and was never told.
  cleanup();
  sessionStorage.clear();
  for (const [name, value] of Object.entries(copied)) sessionStorage.setItem(name, value);
  create = await open();
  fill();
  await create();
  expect(new Set(sent.map(({ key }) => key)).size).toBe(1);
});

it("asks about details that were only written another way", async () => {
  address.query = "customerName=Mock+A&customerEmail=a%40example.com";
  const create = await open();
  type("Address", "1 Example St");
  fireEvent.blur(field("Address"));
  type("Customer Name *", "Jo Mock");
  type("Email *", "jo@example.com");
  type("Address", "1 EXAMPLE ST. ");
  await create();
  expect(sent).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: /^another customer/i }));
  await create();
  expect(sent[0].body).toMatchObject({ customerName: "Jo Mock", customerAddress: null });
});

it("sends an emptied footer as empty, not as none", async () => {
  const create = await open();
  type("Customer Name *", "Jo Mock");
  type("Email *", "jo@example.com");
  fireEvent.change(screen.getByDisplayValue("Thank you for your business!"), { target: { value: "" } });
  await create();
  expect(sent[0].body).toMatchObject({ footer: "" });
});

it("takes the listed client's details off once the form names someone else", async () => {
  const create = await open();
  fireEvent.click(screen.getByRole("button", { name: /existing client/i }));
  type("Select Client *", "client_a");
  type("Customer Name *", "Someone Else");
  type("Email *", "else@example.com");
  await create();
  expect(sent).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: /^another customer/i }));
  expect(toast).toHaveBeenLastCalledWith(ANOTHER_CUSTOMER);
  await create();
  expect(sent[0].body).toMatchObject({
    customerName: "Someone Else",
    customerPhone: null,
    customerAddress: null,
  });
  expect(sent[0].body).not.toHaveProperty("clientId");
});

it("takes no typing while the invoice is being made", async () => {
  await open();
  type("Customer Name *", "Jo Mock");
  type("Email *", "jo@example.com");
  let answer!: (response: Response) => void;
  answers = [() => new Promise<Response>((done) => (answer = done))];
  await act(async () => {
    fireEvent.submit(document.querySelector("form")!);
  });
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(field("Description *")).toBeDisabled();
  await act(async () => answer(Response.json({ error: "no" }, { status: 400 })));
  await waitFor(() => expect(field("Description *")).toBeEnabled());
});

it("sends nothing when the browser cannot keep a note of the invoice", async () => {
  const create = await open();
  type("Customer Name *", "Jo Mock");
  type("Email *", "jo@example.com");
  // Blocked outright, or taken and quietly dropped.
  for (const setItem of [() => { throw new DOMException("blocked", "SecurityError"); }, () => {}]) {
    const storage = vi.spyOn(Storage.prototype, "setItem").mockImplementation(setItem);
    await create();
    storage.mockRestore();
    expect(toast.error).toHaveBeenLastCalledWith(NOT_KEPT);
  }
  expect(sent).toHaveLength(0);
});

it("asks for a price that was left empty instead of making the line free", async () => {
  const create = await open();
  type("Customer Name *", "Jo Mock");
  type("Email *", "jo@example.com");
  type("Unit Price ($) *", "");
  await create();
  expect(sent).toHaveLength(0);
  expect(toast.error).toHaveBeenLastCalledWith("Line 1 needs a price");
  expect(field("Unit Price ($) *").value).toBe("");
});

it("makes nothing when it can't tell who is signed in", async () => {
  expect(await postInvoiceOnce("", { customerName: "Mock" })).toEqual({ kind: "refused", message: NOT_SIGNED_IN });
  expect(sent).toEqual([]);
  expect(localStorage).toHaveLength(0);
});

it("asks whose the details are when only the email of a link's customer changes", async () => {
  address.query = "customerName=Mock+Client&customerEmail=a%40example.com";
  const create = await open();
  type("Email *", "b@example.com");
  await create();
  expect(sent).toHaveLength(0);
  expect(toast.error).toHaveBeenLastCalledWith(ANSWER_FIRST);
  fireEvent.click(screen.getByRole("button", { name: /^another customer/i }));
  expect(field("Customer Name *").value).toBe("");
});
