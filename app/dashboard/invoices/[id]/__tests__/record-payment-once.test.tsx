// @vitest-environment jsdom
/**
 * A part payment whose answer is lost may have been saved. Pressing Record
 * Payment again must not record the money twice.
 */
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }));
vi.mock("react-hot-toast", () => ({ default: toast }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: { user: { id: "owner_1", role: "ADMIN" } },
    status: "authenticated",
  }),
}));

import InvoiceDetailPage from "../page";

const invoice = {
  id: "inv_1",
  invoiceNumber: "INV-1",
  status: "SENT",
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
  updatedAt: "2026-11-03T01:00:00.000Z",
};

let answers: Array<number | "lost">;
let keys: string[];
let bodies: string[];
let amountDue: number;
let creditedCents: number;
let variationsStatus: number;
let sendKeys: string[];
let sendBodies: string[];
let status: string;
/** What the server says became of an unanswered payment. */
let outcome: string;
let emails: object[];
let confirmed: boolean | undefined;
/** The answer to a payment is cut off after its status. */
let cutOff: boolean;
let deleted: string[];
/** Holds back the answer to the next payment until it is called. */
let paymentWait: Promise<void> | null;
/** What the sync says: null when its answer was cut off. */
let syncAnswer: object | null;
/** Holds back the next load of the invoice until it is called. */
let slow: Promise<void> | null;
let shippingAmount: number;
/** What the balance is by the time the page asks about a lost payment. */
let dueWhenAsked: number | null;
/** Whether the business's own day can be read. */
let zoneKnown = true;
/** The business's zone, as it comes with the invoice. */
let timeZone: string | undefined;
let variations: object[][];

beforeEach(async () => {
  keys = [];
  bodies = [];
  amountDue = 11000;
  creditedCents = 0;
  variationsStatus = 200;
  sendKeys = [];
  sendBodies = [];
  status = "SENT";
  outcome = "pending";
  emails = [];
  confirmed = true;
  cutOff = false;
  deleted = [];
  paymentWait = null;
  syncAnswer = { success: true };
  slow = null;
  shippingAmount = 0;
  dueWhenAsked = null;
  timeZone = undefined;
  variations = [[]];
  localStorage.clear();
  toast.error.mockClear();
  toast.success.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("/api/invoices/inv_1/payments?attempt=")) {
        amountDue = dueWhenAsked ?? amountDue;
        return { ok: true, status: 200, json: async () => ({ outcome }) };
      }
      if (url === "/api/invoices/inv_1/payments") {
        keys.push(new Headers(init?.headers).get("Idempotency-Key") ?? "");
        bodies.push(String(init?.body));
        const answer = answers.shift();
        await paymentWait;
        if (answer === "lost") throw new TypeError("network");
        return {
          ok: answer === 201,
          status: answer,
          headers: new Headers(
            answer === 201 && keys.indexOf(keys.at(-1)!) < keys.length - 1
              ? { "Idempotent-Replayed": "true" }
              : {},
          ),
          json: async () => (answer === 201 && !cutOff ? { payment: { id: "pay_1" } } : {}),
        };
      }
      if (url === "/api/invoices/inv_1/sync") {
        return {
          ok: true,
          status: 200,
          json: async () => {
            if (!syncAnswer) throw new SyntaxError("cut off");
            return syncAnswer;
          },
        };
      }
      if (url === "/api/invoices/inv_1/variations" && variationsStatus !== 200) {
        return { ok: false, status: variationsStatus, json: async () => ({}) };
      }
      if (url === "/api/invoices/inv_1/send") {
        sendKeys.push(new Headers(init?.headers).get("Idempotency-Key") ?? "");
        sendBodies.push(String(init?.body));
        const answer = answers.shift();
        if (answer === "lost") throw new TypeError("network");
        return { ok: answer === 200, status: answer, json: async () => ({ confirmed }) };
      }
      if (url === "/api/gst-treatment") {
        return { ok: zoneKnown, status: zoneKnown ? 200 : 500, json: async () => ({ data: { country: "AU" } }) };
      }
      if (init?.method === "DELETE") {
        deleted.push(url);
        return { ok: true, status: 200, json: async () => ({ success: true }) };
      }
      const now = { ...invoice, sentDate: "2026-12-31T20:00:00.000Z", status, amountDue, creditedCents, emails, shippingAmount };
      if (url === "/api/invoices/inv_1" && slow) {
        const wait = slow;
        slow = null;
        await wait;
      }
      return {
        ok: true,
        status: 200,
        json: async () =>
          url === "/api/invoices/inv_1"
            ? { invoice: now, timeZone }
            : {
                variations: variations[url.includes("after=") ? 1 : 0],
                next: variations.length > 1 && !url.includes("after=") ? "a_b" : null,
                addons: [],
                owned: [],
              },
      };
    }),
  );
  await act(async () => {
    render(<InvoiceDetailPage params={Promise.resolve({ id: "inv_1" })} />);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const open = async () => {
  fireEvent.click((await screen.findAllByRole("button", { name: /record payment/i }))[0]);
};
const amountBox = () => document.querySelector<HTMLInputElement>('form input[type="number"]')!;
const pay = async (amount: string) => {
  fireEvent.change(amountBox(), { target: { value: amount } });
  await act(async () => {
    fireEvent.submit(amountBox().closest("form")!);
  });
};

it("sends the same payment again under the same key after a lost answer", async () => {
  answers = ["lost", 201, 201];
  await open();
  await pay("30");
  await pay("30");
  expect(keys[0]).not.toBe("");
  expect(keys[1]).toBe(keys[0]);
  expect(toast.success).toHaveBeenLastCalledWith(
    expect.stringMatching(/already recorded/),
  );

  await open();
  await pay("30");
  expect(keys[2]).not.toBe(keys[0]);
});

it("asks to check the invoice before sending different details after a lost answer", async () => {
  answers = ["lost", 201];
  await open();
  await pay("30");
  await pay("40");
  expect(keys).toHaveLength(1);
  expect(toast.error).toHaveBeenLastCalledWith(
    expect.stringMatching(/may already have been recorded/),
  );
  await pay("40");
  expect(keys).toHaveLength(2);
  expect(keys[1]).not.toBe(keys[0]);
});

it("keeps the key when the details are changed and then changed back", async () => {
  answers = ["lost", 201];
  await open();
  await pay("30");
  await pay("40");
  await pay("30");
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
});

it("sends the same request from another tab, even once the balance has changed", async () => {
  answers = ["lost", 201];
  await open();
  await pay("30");
  cleanup();
  // The lost payment was saved, so the other tab opens on the new balance.
  amountDue = 8000;
  await act(async () => {
    render(<InvoiceDetailPage params={Promise.resolve({ id: "inv_1" })} />);
  });
  await open();
  await pay("30");
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
  expect(bodies[1]).toBe(bodies[0]);
});

it("says which balance the payment was worked out from", async () => {
  answers = [201];
  await open();
  await pay("30");
  expect(JSON.parse(bodies[0])).toMatchObject({ amount: 3000, expectedAmountDue: 11000 });
});

it("keeps the key after a server error, a clash, or an answer that never looked", async () => {
  answers = [500, 409, 401, 403, 429, 201];
  await open();
  for (let i = 0; i < 6; i++) await pay("30");
  expect(new Set(keys).size).toBe(1);
});

it("uses a new key after a clear refusal", async () => {
  answers = [400, 201];
  await open();
  await pay("30");
  await pay("30");
  expect(keys).toHaveLength(2);
  expect(keys[1]).not.toBe(keys[0]);
});

it("shows the credit and what is still due when nothing has been paid", async () => {
  cleanup();
  amountDue = 8000;
  creditedCents = 3000;
  await act(async () => {
    render(<InvoiceDetailPage params={Promise.resolve({ id: "inv_1" })} />);
  });
  expect((await screen.findByText("Credit Applied")).parentElement).toHaveTextContent("-$30.00");
  expect(screen.getByText("Amount Due").parentElement).toHaveTextContent("$80.00");
});

it("sends a lost payment again even when more than the rest was paid", async () => {
  answers = ["lost", 201];
  await open();
  await pay("70");
  cleanup();
  amountDue = 4000;
  await act(async () => {
    render(<InvoiceDetailPage params={Promise.resolve({ id: "inv_1" })} />);
  });
  await open();
  await pay("70");
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
  // A new one is still held to what is owed.
  await open();
  await pay("71");
  expect(keys).toHaveLength(2);
  expect(toast.error).toHaveBeenLastCalledWith("Payment amount exceeds amount due");
});

it("sends nothing when the browser cannot keep a note of the payment", async () => {
  answers = [201];
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("blocked", "SecurityError");
  });
  await open();
  await pay("30");
  expect(keys).toHaveLength(0);
  expect(toast.error).toHaveBeenLastCalledWith(expect.stringMatching(/^This was not sent.*If you tried it before, check the payments/));
});

it("says the variations could not be loaded, never that there are none", async () => {
  cleanup();
  variationsStatus = 500;
  await act(async () => {
    render(<InvoiceDetailPage params={Promise.resolve({ id: "inv_1" })} />);
  });
  expect(screen.getByText(/variations could not be loaded/i)).toBeInTheDocument();
  expect(screen.queryByText("No variations for this invoice")).toBeNull();
  variationsStatus = 200;
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  });
  expect(screen.getByText("No variations for this invoice")).toBeInTheDocument();
});

it("tries a send again under the same key until it is answered", async () => {
  cleanup();
  status = "DRAFT";
  await act(async () => {
    render(<InvoiceDetailPage params={Promise.resolve({ id: "inv_1" })} />);
  });
  answers = ["lost", 504, 200, 200];
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send Invoice" }));
    });
  }
  expect(sendKeys).toHaveLength(4);
  expect(new Set(sendKeys.slice(0, 3)).size).toBe(1);
  expect(sendKeys[3]).not.toBe(sendKeys[2]);
  // Each one says which version was on the screen.
  expect(new Set(sendBodies)).toEqual(
    new Set([JSON.stringify({ expectedUpdatedAt: invoice.updatedAt })]),
  );
});

it("says a lost payment was recorded, then takes an equal one as another payment", async () => {
  answers = ["lost", 201];
  await open();
  await pay("30");
  outcome = "recorded";
  amountDue = 8000;
  await pay("30");
  // Nothing is sent until the person has seen that the first one is there.
  expect(keys).toHaveLength(1);
  expect(toast.success).toHaveBeenLastCalledWith(
    expect.stringMatching(/earlier payment of \$30\.00 was recorded/),
  );
  // It is off the form, so one more press cannot record it again.
  if (!document.querySelector('form input[type="number"]')) await open();
  expect(amountBox().value).toBe("");
  await pay("30");
  expect(keys).toHaveLength(2);
  expect(keys[1]).not.toBe(keys[0]);
  expect(JSON.parse(bodies[1])).toMatchObject({ amount: 3000, expectedAmountDue: 8000 });
});

it("says so on opening the invoice again", async () => {
  answers = ["lost"];
  await open();
  await pay("30");
  cleanup();
  outcome = "recorded";
  await act(async () => {
    render(<InvoiceDetailPage params={Promise.resolve({ id: "inv_1" })} />);
  });
  expect(toast.success).toHaveBeenLastCalledWith(
    expect.stringMatching(/earlier payment of \$30\.00 was recorded/),
  );
  expect(localStorage).toHaveLength(0);
});

it("starts afresh once the server says the lost payment was never recorded", async () => {
  answers = ["lost", 201];
  await open();
  await pay("30");
  outcome = "not-recorded";
  // By now it can't still be on its way.
  const later = Date.now() + 6 * 60_000;
  vi.spyOn(Date, "now").mockImplementation(() => later);
  await pay("40");
  expect(keys).toHaveLength(2);
  expect(keys[1]).not.toBe(keys[0]);
});

it("keeps a lost payment that may still be on its way, and sends it under its own key", async () => {
  answers = ["lost", 201];
  await open();
  await pay("30");
  outcome = "not-recorded";
  await pay("30");
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
});

it("leaves another payment being typed when an earlier one turns out to be recorded", async () => {
  answers = ["lost"];
  await open();
  await pay("30");
  outcome = "recorded";
  amountDue = 8000;
  await pay("40");
  expect(keys).toHaveLength(1);
  expect(toast.success).toHaveBeenLastCalledWith(expect.stringMatching(/\$30\.00 was recorded/));
  expect(amountBox().value).toBe("40");
});

it.each(["PAID", "WRITTEN_OFF", "REFUNDED", "CANCELLED", "DRAFT"])(
  "does not offer to record a payment on a %s invoice",
  async (settled) => {
    cleanup();
    status = settled;
    await act(async () => {
      render(<InvoiceDetailPage params={Promise.resolve({ id: "inv_1" })} />);
    });
    expect(screen.queryByRole("button", { name: /record payment/i })).toBeNull();
  },
);

it("says when the email was not confirmed, and sends again only when asked", async () => {
  cleanup();
  status = "DRAFT";
  await act(async () => {
    render(<InvoiceDetailPage params={Promise.resolve({ id: "inv_1" })} />);
  });
  expect(screen.queryByRole("button", { name: "Send it again" })).toBeNull();
  answers = [200, 200];
  confirmed = false;
  status = "SENT";
  emails = [{ emailType: "SENT", sentAt: "2026-11-03T01:00:00.000Z", resendEmailId: null }];
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send Invoice" }));
  });
  expect(toast.error).toHaveBeenLastCalledWith(expect.stringMatching(/could not confirm/));
  expect(screen.getByRole("status")).toHaveTextContent(/could not confirm/);
  confirmed = true;
  emails = [
    { emailType: "SENT", sentAt: "2026-11-03T02:00:00.000Z", resendEmailId: "mail_2" },
    ...emails,
  ];
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send it again" }));
  });
  expect(sendKeys).toHaveLength(2);
  expect(sendKeys[1]).not.toBe(sendKeys[0]);
  expect(screen.queryByText(/could not confirm/)).toBeNull();
});

const show = async () => {
  cleanup();
  await act(async () => {
    render(<InvoiceDetailPage params={Promise.resolve({ id: "inv_1" })} />);
  });
};

it("does not take a cut-off answer for a payment, and tries again under the same key", async () => {
  answers = [201, 201];
  cutOff = true;
  await open();
  await pay("30");
  expect(toast.success).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenLastCalledWith(expect.stringMatching(/could not confirm the payment/));
  cutOff = false;
  await pay("30");
  expect(keys[1]).toBe(keys[0]);
});

it("does not take a cut-off answer for a sent email, and asks again under the same key", async () => {
  status = "DRAFT";
  await show();
  answers = [200, 200];
  confirmed = undefined;
  const send = () =>
    act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send Invoice" }));
    });
  await send();
  expect(toast.success).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenLastCalledWith(expect.stringMatching(/could not confirm the invoice was sent/));
  confirmed = true;
  await send();
  expect(sendKeys[1]).toBe(sendKeys[0]);
});

it("offers to send again only while the invoice can still be sent", async () => {
  emails = [{ emailType: "SENT", sentAt: "2026-11-03T01:00:00.000Z", resendEmailId: null }];
  status = "OVERDUE";
  await show();
  expect(screen.getByRole("status")).toHaveTextContent(/could not confirm/);
  expect(screen.queryByRole("button", { name: "Send it again" })).toBeNull();
});

it("says which version it is deleting", async () => {
  status = "DRAFT";
  await show();
  fireEvent.click(screen.getAllByRole("button", { name: /delete/i })[0]);
  await act(async () => {
    fireEvent.click(screen.getAllByRole("button", { name: /delete/i }).at(-1)!);
  });
  expect(deleted).toEqual([
    `/api/invoices/inv_1?expectedUpdatedAt=${encodeURIComponent(invoice.updatedAt)}`,
  ]);
});

it("shows no stray zero when there is no shipping", async () => {
  await show();
  // A count, such as how many variations there are, is in its own badge.
  const stray = [...document.querySelectorAll("div")].flatMap((element) =>
    [...element.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE && node.textContent === "0"),
  );
  expect(stray).toEqual([]);
});

it("does not put a slow first load over a newer one", async () => {
  answers = ["lost"];
  await open();
  await pay("30");
  // The page is opened again. Its first load is slow, and by the time that
  // arrives the payment has been found and the invoice loaded again.
  let arrive = () => {};
  slow = new Promise((resolve) => (arrive = resolve));
  outcome = "recorded";
  dueWhenAsked = 8000;
  await show();
  expect(screen.getByText("Amount Due").parentElement).toHaveTextContent("$80.00");
  await act(async () => {
    arrive();
  });
  expect(screen.getByText("Amount Due").parentElement).toHaveTextContent("$80.00");
});

it("keeps another payment typed while the first is being recorded", async () => {
  answers = [201];
  let recorded!: () => void;
  paymentWait = new Promise((done) => (recorded = done));
  await open();
  await pay("30");
  fireEvent.change(amountBox(), { target: { value: "45" } });
  await act(async () => recorded());
  expect(toast.success).toHaveBeenCalled();
  expect(amountBox()).toHaveValue(45);
});

it("keeps an equal payment typed while the first is being recorded", async () => {
  answers = [201];
  let recorded!: () => void;
  paymentWait = new Promise((done) => (recorded = done));
  await open();
  await pay("30");
  fireEvent.change(amountBox(), { target: { value: "" } });
  fireEvent.change(amountBox(), { target: { value: "30.00" } });
  await act(async () => recorded());
  expect(toast.success).toHaveBeenCalled();
  expect(amountBox().value).toBe("30.00");
});

it("starts each payment on the day it is now", async () => {
  const day = () => document.querySelector<HTMLInputElement>("#payment-day")!;
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 10, 12) });
  try {
    await open();
    expect(day().value).toBe("2026-12-10");
    fireEvent.change(day(), { target: { value: "2026-12-01" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    vi.setSystemTime(new Date(2026, 11, 11, 12));
    await open();
    expect(day().value).toBe("2026-12-11");
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ["that it could not be confirmed, when the answer was cut off", null, "error", /could not confirm/],
  ["that it could not be confirmed, when the answer isn't a yes", { success: "false" }, "error", /could not confirm/],
  ["that it was synced", { success: true }, "success", /synced successfully/],
] as const)("says %s", async (_name, answer, kind, message) => {
  syncAnswer = answer;
  fireEvent.click(await screen.findByRole("button", { name: /sync to accounting/i }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /^.*xero$/i }));
  });
  expect(toast[kind]).toHaveBeenLastCalledWith(expect.stringMatching(message));
  if (kind === "error") expect(toast.success).not.toHaveBeenCalled();
});

it("keeps the day with the rest of a payment left on the form", async () => {
  const day = () => document.querySelector<HTMLInputElement>("#payment-day")!;
  await open();
  fireEvent.change(amountBox(), { target: { value: "30" } });
  fireEvent.change(day(), { target: { value: "2026-12-01" } });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await open();
  expect(amountBox().value).toBe("30");
  expect(day().value).toBe("2026-12-01");
});

it("asks for the day when the business's own isn't known", async () => {
  cleanup();
  zoneKnown = false;
  try {
    await act(async () => {
      render(<InvoiceDetailPage params={Promise.resolve({ id: "inv_1" })} />);
    });
    await open();
    expect(document.querySelector<HTMLInputElement>("#payment-day")!.value).toBe("");
  } finally {
    zoneKnown = true;
  }
});

it("sends the day the money came, not the day it is written down", async () => {
  answers = [201];
  await open();
  fireEvent.change(screen.getByLabelText("Date Received *"), { target: { value: "2026-11-27" } });
  await pay("30");
  expect(JSON.parse(bodies[0])).toMatchObject({ paymentDate: "2026-11-27" });
});

const again = async () => {
  cleanup();
  await act(async () => {
    render(<InvoiceDetailPage params={Promise.resolve({ id: "inv_1" })} />);
  });
};

it("keeps the day of a payment begun before midnight", async () => {
  const day = () => document.querySelector<HTMLInputElement>("#payment-day")!;
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T13:50:00Z") });
  try {
    timeZone = "Australia/Brisbane";
    await again();
    await open();
    fireEvent.change(amountBox(), { target: { value: "30" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    vi.setSystemTime(new Date("2026-12-10T14:10:00Z"));
    await open();
    expect(day().value).toBe("2026-12-10");
  } finally {
    vi.useRealTimers();
  }
});

it("takes the business's day from the invoice's own answer", async () => {
  const day = () => document.querySelector<HTMLInputElement>("#payment-day")!;
  zoneKnown = false;
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-31T20:00:00Z") });
  try {
    // Nobody knows the day, so none is refused.
    await again();
    await open();
    expect([day().value, day().max]).toEqual(["", ""]);
    timeZone = "Australia/Brisbane";
    await again();
    await open();
    expect([day().value, day().max]).toEqual(["2027-01-01", "2027-01-01"]);
    expect(screen.getByText(/^Sent\s+1 Jan 2027|^Sent\s+01\/01\/2027/)).toBeInTheDocument();
  } finally {
    zoneKnown = true;
    vi.useRealTimers();
  }
});

it("lists the variations of every page", async () => {
  const one = (id: string) => ({ ...invoice, id, invoiceNumber: id, createdAt: invoice.invoiceDate });
  variations = [[one("V-1")], [one("V-201")]];
  await again();
  expect(screen.getByText("V-1")).toBeInTheDocument();
  expect(screen.getByText("V-201")).toBeInTheDocument();
});
