// @vitest-environment jsdom
/**
 * RA-9215: an owner who already issued their own tax invoice must be able to
 * say why both stand. The API answers with the real error envelope here, so
 * the panel and the route are held to the same shape.
 */
import React from "react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { apiError } from "@/lib/api-errors";

vi.mock("@/hooks/use-organization-gst", async () => {
  const { getGstTreatment } = await import("@/lib/gst-rules");
  return { useOrganizationGst: () => ({ treatment: getGstTreatment("AU"), ready: true, failed: false }) };
});

import InsurerIssuedInvoicesPanel from "../InsurerIssuedInvoicesPanel";

const fetchMock = vi.fn();
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
let answer: () => Response;

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (_url: string, init?: RequestInit) =>
    init?.method === "POST" ? answer() : Response.json({ data: { invoices: [], total: 0 } }),
  );
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function fill(amount: string) {
  fireEvent.change(screen.getByLabelText("Insurer's invoice number"), { target: { value: "RCTI-1" } });
  fireEvent.change(screen.getByLabelText("Date issued"), { target: { value: "2026-12-10" } });
  fireEvent.change(screen.getByLabelText(/Amount before GST/), { target: { value: amount } });
}

describe("insurer-issued invoices panel", () => {
  it("asks why both stand, then sends the reason", async () => {
    answer = () =>
      apiError(undefined, {
        code: "CONFLICT",
        message: "You already issued tax invoice INV-0004 for this job.",
        status: 409,
        fields: { overrideReason: "Say why both tax invoices stand" },
      });
    render(<InsurerIssuedInvoicesPanel clientId="c1" />);
    fill("1000");
    fireEvent.click(screen.getByRole("button", { name: "Record insurer invoice" }));
    const reason = await screen.findByLabelText("Why both tax invoices stand");

    answer = () => Response.json({ data: { id: "r1" } }, { status: 201 });
    fireEvent.change(reason, { target: { value: "Ours was credited" } });
    fireEvent.click(screen.getByRole("button", { name: "Record insurer invoice" }));
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(JSON.parse(posts()[1][1].body)).toMatchObject({ subtotalExGST: 100000, overrideReason: "Ours was credited" });
  });

  it("says when older invoices are not listed, and only then", async () => {
    const invoice = { id: "r1", rctiNumber: "RCTI-1", issueDate: "2026-12-10", totalIncGST: 110000, overrideReason: null };
    fetchMock.mockImplementation(async () => Response.json({ data: { invoices: [invoice], total: 101 } }));
    render(<InsurerIssuedInvoicesPanel clientId="c1" />);
    expect(await screen.findByText(/latest 1 of 101/)).toBeInTheDocument();
    cleanup();
    fetchMock.mockImplementation(async () => Response.json({ data: { invoices: [invoice], total: 1 } }));
    render(<InsurerIssuedInvoicesPanel clientId="c1" />);
    expect(await screen.findByText(/RCTI-1/)).toBeInTheDocument();
    expect(screen.queryByText(/latest/)).toBeNull();
  });

  it.each([["1,234.50", 123450], ["$1,100", 110000], ["1,5", -1], ["1e3", -1], ["1.234", -1], ["10.0055", -1], ["-5", -1]])(
    "sends %s typed as the amount as %s cents",
    async (typed, cents) => {
      answer = () => Response.json({ data: { id: "r1" } }, { status: 201 });
      render(<InsurerIssuedInvoicesPanel clientId="c1" />);
      fill(typed);
      fireEvent.click(screen.getByRole("button", { name: "Record insurer invoice" }));
      await waitFor(() => expect(posts()).toHaveLength(1));
      expect(JSON.parse(posts()[0][1].body).subtotalExGST).toBe(cents);
    },
  );

  it("does not ask for a reason on a different refusal", async () => {
    answer = () => apiError(undefined, { code: "CONFLICT", message: "Already recorded", status: 409 });
    render(<InsurerIssuedInvoicesPanel clientId="c1" />);
    fill("1000");
    fireEvent.click(screen.getByRole("button", { name: "Record insurer invoice" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Already recorded");
    expect(screen.queryByLabelText("Why both tax invoices stand")).toBeNull();
  });

  it("sends the GST the insurer printed, including none, and leaves it out when blank", async () => {
    answer = () => Response.json({ data: { id: "r1" } }, { status: 201 });
    render(<InsurerIssuedInvoicesPanel clientId="c1" />);
    fill("1000");
    fireEvent.change(screen.getByLabelText(/GST on the invoice/), { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Record insurer invoice" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(posts()[0][1].body).gstAmount).toBe(0);

    await waitFor(() => expect(screen.getByLabelText(/Amount before GST/)).toHaveValue(""));
    fill("1000");
    fireEvent.click(screen.getByRole("button", { name: "Record insurer invoice" }));
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(JSON.parse(posts()[1][1].body).gstAmount).toBeNull();
  });

  it("does not send a blank amount as a $0 tax invoice", async () => {
    answer = () => Response.json({ data: { id: "r1" } }, { status: 201 });
    render(<InsurerIssuedInvoicesPanel clientId="c1" />);
    fill(" ");
    fireEvent.click(screen.getByRole("button", { name: "Record insurer invoice" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/amount/i);
    expect(posts()).toHaveLength(0);
  });
});
