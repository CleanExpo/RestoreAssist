/**
 * @vitest-environment jsdom
 */
/**
 * RA-9280 — the page kept the { invoice } wrapper as the invoice, so it showed
 * $NaN and an invalid date, and with no line rates to read it sent every
 * variation at 10%, on New Zealand and GST-free invoices too.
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

vi.mock("@/lib/locale/format", async (actual) => {
  const real = await actual<typeof import("@/lib/locale/format")>();
  return { ...real, formatMoney: vi.fn(real.formatMoney) };
});
const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { id: "owner_1" } }, status: "authenticated" }),
}));
vi.mock("react-hot-toast", () => ({
  default: { success: vi.fn(), error: vi.fn() },
}));

import toast from "react-hot-toast";
import { formatMoney } from "@/lib/locale/format";
import InvoiceVariationsPage from "../page";

const invoice = (currency: string, gstRate: number, totalIncGST: number) => ({
  id: "inv-1",
  invoiceNumber: "RA-2026-0001",
  status: "SENT",
  totalIncGST,
  customerName: "Client",
  customerEmail: "client@example.com",
  updatedAt: "2026-12-01T00:00:00.000Z",
  amountDue: totalIncGST,
  dueDate: "2027-01-14T00:00:00.000Z",
  currency,
  lineItems: [{ gstRate }],
});

const variation = (currency: string, totalIncGST: number) => ({
  ...invoice(currency, 0, totalIncGST),
  id: `variation-${currency}`,
  invoiceNumber: `RA-2026-0001-V-${currency}`,
  createdAt: "2027-01-02T00:00:00.000Z",
});

async function open(original: object, variations: object[] = []) {
  // Both routes answer as they really do.
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => ({
    ok: true,
    status: 200,
    json: async () =>
      url.endsWith("/variations")
        ? { original, variations, next: null, timeZone: "Australia/Brisbane" }
        : { invoice: original },
  }));
  vi.stubGlobal("fetch", fetchMock);
  await act(async () => {
    render(<InvoiceVariationsPage params={Promise.resolve({ id: "opened" })} />);
  });
  await screen.findByText("RA-2026-0001");
  return fetchMock;
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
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
    // Opened from another variation, it is still sent to the original.
    expect(post()![0]).toBe("/api/invoices/inv-1/variations");
    const body = JSON.parse(String(post()![1]!.body));
    // So one changed since it was shown isn't used.
    expect(body.expectedUpdatedAt).toBe("2026-12-01T00:00:00.000Z");
    const [line] = body.lineItems;
    expect(line).toMatchObject({ quantity: 1, unitPrice: 100 });
    expect(line).not.toHaveProperty("gstRate");
  });

  it("makes one variation however often a lost answer is tried again", async () => {
    const keys: Array<string | null> = [];
    const original = invoice("AUD", 10, 11_000);
    await open(original);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method !== "POST") {
          return Response.json(url.endsWith("/variations") ? { original, variations: [], next: null, timeZone: "Australia/Brisbane" } : { invoice: original });
        }
        keys.push(new Headers(init.headers).get("Idempotency-Key"));
        if (keys.length === 1) throw new TypeError("Failed to fetch");
        return Response.json({ variation: { id: "v_1" } }, { status: 201, headers: { "Idempotent-Replayed": "true" } });
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: /Create Variation/ }));
    fireEvent.change(screen.getByPlaceholderText(/Describe the reason/), { target: { value: "Extra room" } });
    fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "100" } });
    const save = async () =>
      act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /Save Variation/ }));
      });
    await save();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/could not confirm a variation/)));
    await save();
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/already made/)));
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });

  it("shows each variation in its own currency", async () => {
    // Both print a bare "$", so the text alone cannot show which was used.
    await open(invoice("NZD", 15, 115_000), [
      variation("NZD", 11_500),
      variation("AUD", 11_000),
    ]);
    expect(vi.mocked(formatMoney).mock.calls).toEqual(
      expect.arrayContaining([
        [115_000, "NZ"],
        [11_500, "NZ"],
        [11_000, "AU"],
      ]),
    );
  });

  it("leaves the page when the invoice is not found", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })),
    );
    await act(async () => {
      render(
        <InvoiceVariationsPage params={Promise.resolve({ id: "gone" })} />,
      );
    });
    await waitFor(() => expect(push).toHaveBeenCalledWith("/dashboard/invoices"));
    expect(toast.error).toHaveBeenCalledWith("Invoice not found");
  });

  it("does not call a failed load an empty history", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })),
    );
    await act(async () => {
      render(
        <InvoiceVariationsPage params={Promise.resolve({ id: "inv-1" })} />,
      );
    });
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Failed to load invoice data"),
    );
    expect(document.body.textContent).not.toContain("No variations yet");
  });

  it("shows every page of them, what is late, and days where the business is", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-31T15:00:00Z") });
    try {
      const original = { ...invoice("AUD", 10, 11_000), status: "VIEWED", dueDate: "2027-01-31T00:00:00.000Z" };
      const one = (id: string) => ({
        ...variation("AUD", 1_100),
        id,
        invoiceNumber: id,
        dueDate: "2027-02-28T00:00:00.000Z",
        // 1 February in Brisbane.
        createdAt: "2027-01-31T14:30:00.000Z",
      });
      vi.stubGlobal("fetch", async (url: string) =>
        Response.json(
          url.includes("after=")
            ? { original, variations: [one("V-201")], next: null, timeZone: "Australia/Brisbane" }
            : { original, variations: [one("V-1")], next: "a_b", timeZone: "Australia/Brisbane" },
        ),
      );
      await act(async () => {
        render(<InvoiceVariationsPage params={Promise.resolve({ id: "opened" })} />);
      });
      expect(await screen.findByText("V-201")).toBeTruthy();
      expect(screen.getByText("V-1")).toBeTruthy();
      expect(screen.getAllByText("Overdue")).toHaveLength(1);
      expect(screen.getAllByText(/Created\s+1 Feb 2027/)).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  const type = (notes: string) => {
    fireEvent.change(screen.getByPlaceholderText(/Describe the reason/), { target: { value: notes } });
    fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "100" } });
  };
  const answerPosts = (original: object, post: () => Promise<Response>) =>
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? post()
        : Response.json({ original, variations: [], next: null, timeZone: "Australia/Brisbane" }),
    );
  const press = () =>
    act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Save Variation/ }));
    });

  it("keeps what is typed while the last one is being saved", async () => {
    const original = invoice("AUD", 10, 11_000);
    await open(original);
    let saved!: () => void;
    const wait = new Promise<void>((done) => (saved = done));
    answerPosts(original, async () => {
      await wait;
      return Response.json({ variation: { id: "v_1" } }, { status: 201 });
    });
    fireEvent.click(screen.getByRole("button", { name: /Create Variation/ }));
    type("Extra room");
    await press();
    type("Another room");
    await act(async () => saved());
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Variation created"));
    expect(screen.getByDisplayValue("Another room")).toBeTruthy();
  });

  it("shows an original that was changed meanwhile, and keeps the form for it", async () => {
    await open(invoice("AUD", 10, 11_000));
    answerPosts({ ...invoice("AUD", 10, 11_000), customerName: "Somebody Else" }, async () =>
      Response.json({ error: { message: "It was changed" } }, { status: 412 }),
    );
    fireEvent.click(screen.getByRole("button", { name: /Create Variation/ }));
    type("Extra room");
    await press();
    expect(toast.error).toHaveBeenCalledWith("It was changed");
    await waitFor(() => expect(document.body.textContent).toContain("Somebody Else"));
    expect(screen.getByDisplayValue("Extra room")).toBeTruthy();
  });
});
