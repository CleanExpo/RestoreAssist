// @vitest-environment jsdom
/** Deleting from the list deletes the version that was ticked, and no newer one. */
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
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

afterEach(() => vi.unstubAllGlobals());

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
