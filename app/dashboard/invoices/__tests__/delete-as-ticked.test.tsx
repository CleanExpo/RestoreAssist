// @vitest-environment jsdom
/** Deleting from the list deletes the version that was ticked, and no newer one. */
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("react-hot-toast", () => ({ default: { error: vi.fn(), success: vi.fn() } }));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { id: "owner_1" } }, status: "authenticated" }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/dashboard/invoices",
  useSearchParams: () => new URLSearchParams(),
}));

import InvoicesPage from "../page";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("asks to delete the version that was ticked after the list has loaded a newer one", async () => {
  let updatedAt = "2026-10-03T01:00:00.000Z";
  const deleted: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (init?.method === "DELETE") {
      deleted.push(url);
      return Response.json({ error: "changed" }, { status: 409 });
    }
    if (!url.startsWith("/api/invoices?")) return Response.json({});
    return Response.json({
      invoices: [
        {
          id: "inv_1", invoiceNumber: "INV-1", status: "DRAFT", customerName: "Mock", updatedAt,
          invoiceDate: "2026-10-03T00:00:00.000Z", dueDate: "2026-10-17T00:00:00.000Z",
          totalIncGST: 11000, amountPaid: 0, amountDue: 11000, _count: { lineItems: 1, payments: 0 },
        },
      ],
    });
  });
  await act(async () => {
    render(<InvoicesPage />);
  });
  fireEvent.click(await screen.findByLabelText("Select INV-1"));
  updatedAt = "2026-10-04T01:00:00.000Z";
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Search invoices"), { target: { value: "INV" } });
  });
  expect(await screen.findByLabelText("Select INV-1")).toBeChecked();
  fireEvent.click(screen.getByRole("button", { name: /delete selected/i }));
  await act(async () => {
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: /delete/i }));
  });
  expect(deleted).toEqual([`/api/invoices/inv_1?expectedUpdatedAt=${encodeURIComponent("2026-10-03T01:00:00.000Z")}`]);
  // It has changed, so it is ticked again only by someone who has seen it.
  expect(await screen.findByLabelText("Select INV-1")).not.toBeChecked();
});

const row = (id: string, over = {}) => ({
  id, invoiceNumber: id, status: "DRAFT", customerName: "Mock", updatedAt: "2026-10-03T01:00:00.000Z",
  invoiceDate: "2026-10-03T00:00:00.000Z", dueDate: "2026-10-17T00:00:00.000Z",
  totalIncGST: 11000, amountPaid: 0, amountDue: 11000, _count: { lineItems: 1, payments: 0 }, ...over,
});

it("counts only what it would delete once a search hides one that was ticked", async () => {
  let invoices = [row("INV-1"), row("INV-2")];
  vi.stubGlobal("fetch", async (url: string) =>
    Response.json(url.startsWith("/api/invoices?") ? { invoices } : {}),
  );
  await act(async () => {
    render(<InvoicesPage />);
  });
  fireEvent.click(await screen.findByLabelText("Select INV-1"));
  fireEvent.click(screen.getByLabelText("Select INV-2"));
  expect(screen.getByText("2 selected")).toBeInTheDocument();
  invoices = [row("INV-2")];
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Search invoices"), { target: { value: "INV-2" } });
  });
  expect(await screen.findByText("1 selected")).toBeInTheDocument();
});

it("says on the list when the last email wasn't confirmed", async () => {
  const email = (resendEmailId: string | null) => [
    { emailType: "SENT", sentAt: "2026-10-03T01:00:00.000Z", resendEmailId },
  ];
  vi.stubGlobal("fetch", async (url: string) =>
    Response.json(
      url.startsWith("/api/invoices?")
        ? { invoices: [row("INV-1", { status: "SENT", emails: email(null) }), row("INV-2", { status: "SENT", emails: email("m_1") })] }
        : {},
    ),
  );
  await act(async () => {
    render(<InvoicesPage />);
  });
  // Once for each layout, both for the first invoice.
  const notes = await screen.findAllByText("Email not confirmed");
  const one = screen.getAllByText("INV-1").length;
  expect(notes).toHaveLength(one);
  for (const note of notes) {
    // The smallest thing that holds the note and an invoice number is its own.
    let card: HTMLElement | null = note;
    while (card && !/INV-\d/.test(card.textContent ?? "")) card = card.parentElement;
    expect(card).toHaveTextContent("INV-1");
    expect(card).not.toHaveTextContent("INV-2");
  }
});
