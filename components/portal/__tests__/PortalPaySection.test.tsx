// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PublicInvoicePayActions } from "@/components/invoices/PublicInvoicePayActions";
import { clientPortalPanel } from "@/lib/portal/client-portal-theme";
import { PortalPaySection } from "../PortalPaySection";

const owing = [
  { invoiceNumber: "RA-1", amountDue: 132_000, currency: "AUD", payPath: "/invoices/public/one" },
];

function answerWith(invoices: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, json: async () => ({ invoices }) })),
  );
}

beforeEach(() => answerWith(owing));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("what the homeowner sees when they owe something", () => {
  it("is a card like the others on the job page, with a thumb-sized button", async () => {
    render(<PortalPaySection token="t" />);
    const card = await screen.findByRole("region", { name: "Amount owing" });
    for (const name of clientPortalPanel.split(" ")) expect(card.classList).toContain(name);
    expect(card.className).not.toContain("bg-white");
    expect(card.textContent).toContain("$1,320.00");

    const pay = screen.getByRole("link", { name: "View and pay invoice RA-1" });
    expect(pay.getAttribute("href")).toBe("/invoices/public/one");
    expect(pay.classList).toContain("min-h-11");
  });

  it("shows nothing when nothing is owing", async () => {
    answerWith([]);
    const { container } = render(<PortalPaySection token="t" />);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    await Promise.resolve();
    expect(container.innerHTML).toBe("");
  });

  it("has thumb-sized buttons on the invoice page too", () => {
    render(
      <PublicInvoicePayActions
        token="t"
        payment={{ online: true, financeUrl: "https://partner.test/" }}
      />,
    );
    expect(screen.getByRole("button", { name: "Pay now" }).classList).toContain("min-h-11");
    expect(screen.getByRole("link", { name: "Spread the cost" }).classList).toContain("min-h-11");
  });
});
