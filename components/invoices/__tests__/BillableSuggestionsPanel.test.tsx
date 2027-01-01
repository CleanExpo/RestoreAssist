// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
/**
 * Gap sweep 17/12/2026, item 1 — the user adds suggested lines one by one;
 * a line with no rate set cannot be added at $0.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { BillableSuggestionsPanel } from "../BillableSuggestionsPanel";

const body = {
  data: {
    jobLinked: true,
    unitsStillOnSite: 1,
    skipped: [{ reason: "visit_times_missing", detail: "Visit 2 has no usable arrival and departure time" }],
    lines: [
      { key: "labour:weekday", category: "Labour", description: "Labour, weekday (visit 1)", quantity: 2.5, unit: "hours", unitPriceCents: 9500, gstRatePercent: 10, subtotalCents: 23750 },
      { key: "equipment:HEPA_VACUUM", category: "Equipment", description: "HEPA vacuum hire, 1 unit (HV-1)", quantity: 3, unit: "days", unitPriceCents: null, gstRatePercent: 10, subtotalCents: null },
    ],
  },
};

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })));
});

describe("BillableSuggestionsPanel", () => {
  it("adds a priced line once and never offers an unpriced one at $0", async () => {
    const onAdd = vi.fn();
    const { rerender } = render(
      <BillableSuggestionsPanel invoiceId="inv_1" country="AU" addedKeys={new Set()} onAdd={onAdd} />,
    );
    await screen.findByText("Labour, weekday (visit 1)");
    expect(screen.getByText(/no rate set on your price list/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Set the rate" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Add" })).toHaveLength(1);
    expect(screen.getByText(/still on site, counted to today/)).toBeInTheDocument();
    expect(screen.getByText(/Visit 2 has no usable arrival and departure time/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ key: "labour:weekday", unitPriceCents: 9500 }));

    rerender(
      <BillableSuggestionsPanel invoiceId="inv_1" country="AU" addedKeys={new Set(["labour:weekday"])} onAdd={onAdd} />,
    );
    expect(screen.getByRole("button", { name: "Added" })).toBeDisabled();
  });

  it("shows nothing for an invoice with no linked job", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ data: { jobLinked: false, lines: [], skipped: [], unitsStillOnSite: 0 } }), { status: 200 })),
    );
    const { container } = render(
      <BillableSuggestionsPanel invoiceId="inv_1" country="AU" addedKeys={new Set()} onAdd={() => {}} />,
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(container).toBeEmptyDOMElement();
  });
});
