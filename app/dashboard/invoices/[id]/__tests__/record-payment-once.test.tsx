// @vitest-environment jsdom
/**
 * A part payment whose answer is lost may have been saved. Pressing Record
 * Payment again must not record the money twice.
 */
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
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
let confirmed: boolean;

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
  localStorage.clear();
  toast.error.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("/api/invoices/inv_1/payments?attempt=")) {
        return { ok: true, status: 200, json: async () => ({ outcome }) };
      }
      if (url === "/api/invoices/inv_1/payments") {
        keys.push(new Headers(init?.headers).get("Idempotency-Key") ?? "");
        bodies.push(String(init?.body));
        const answer = answers.shift();
        if (answer === "lost") throw new TypeError("network");
        return {
          ok: answer === 201,
          status: answer,
          headers: new Headers(
            answer === 201 && keys.indexOf(keys.at(-1)!) < keys.length - 1
              ? { "Idempotent-Replayed": "true" }
              : {},
          ),
          json: async () => ({}),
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
      return {
        ok: true,
        status: 200,
        json: async () =>
          url === "/api/invoices/inv_1"
            ? { invoice: { ...invoice, status, amountDue, creditedCents, emails } }
            : { variations: [], addons: [], owned: [] },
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
  expect(toast.error).toHaveBeenLastCalledWith(expect.stringMatching(/^Nothing was recorded/));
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
  await pay("40");
  expect(keys).toHaveLength(2);
  expect(keys[1]).not.toBe(keys[0]);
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
