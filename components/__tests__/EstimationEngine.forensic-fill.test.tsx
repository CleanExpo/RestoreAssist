/**
 * @vitest-environment jsdom
 */
/**
 * RA-8967 — on a Biohazard report the estimate can be filled from the locked
 * price list, and what is saved is what the list says.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";

vi.mock("react-hot-toast", () => ({
  default: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("@/components/EstimateStatusWorkflow", () => ({
  EstimateStatusWorkflow: () => null,
  estimateForParent: () => null,
}));
vi.mock("@/components/estimation/LineItemLibraryPicker", () => ({
  LineItemLibraryPicker: () => null,
}));
vi.mock("@/components/estimation/ImportRoomsFromFloorPlanButton", () => ({
  ImportRoomsFromFloorPlanButton: () => null,
}));

import EstimationEngine from "@/components/EstimationEngine";

const biohazard = {
  hazardType: "Biohazard",
  user: { organization: { country: "AU" } },
};
const button = /Fill from bio price list/;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function open(reportData: unknown, initialEstimateData?: unknown) {
  const view = render(
    <EstimationEngine
      reportId="report-1"
      reportData={reportData}
      initialEstimateData={initialEstimateData}
      onEstimateComplete={() => {}}
      onCancel={() => {}}
    />,
  );
  const tab = view.getByRole("tab", { name: /Line Items/i });
  fireEvent.mouseDown(tab);
  fireEvent.click(tab);
  return view;
}

describe("EstimationEngine price-list fill", () => {
  it("is offered on a Biohazard report only", () => {
    expect(open(biohazard).queryByRole("button", { name: button })).not.toBeNull();
    cleanup();
    expect(open({ hazardType: "Water" }).queryByRole("button", { name: button })).toBeNull();
    cleanup();
    expect(open(undefined).queryByRole("button", { name: button })).toBeNull();
  });

  it("is not offered to a New Zealand business: the list is in Australian dollars", () => {
    const view = open({ hazardType: "Biohazard", user: { organization: { country: "NZ" } } });
    expect(view.queryByRole("button", { name: button })).toBeNull();
  });

  it("cannot be used on an approved estimate", () => {
    const view = open(biohazard, { id: "e1", status: "APPROVED", lineItems: [] });
    expect((view.getByRole("button", { name: button }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("replaces the lines and saves them with no markup or rounding", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ id: "e1" }) }));
    vi.stubGlobal("fetch", fetchMock);
    const view = open(biohazard, {
      id: "e1",
      status: "DRAFT",
      lineItems: [
        { id: "old", category: "Contents", description: "Old line", qty: 1, unit: "each", rate: 999, subtotal: 999 },
      ],
    });

    fireEvent.click(view.getByRole("button", { name: button }));
    expect(view.getByRole("dialog").textContent).toMatch(/replaces all 1 line/i);
    fireEvent.change(view.getByLabelText("Visit 1 date"), { target: { value: "2026-12-07" } });
    fireEvent.change(view.getByLabelText("Visit 1 hours worked"), { target: { value: "4" } });
    fireEvent.click(view.getByRole("button", { name: "Replace estimate lines" }));
    fireEvent.click(view.getByRole("button", { name: /Save Estimate/ }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, { body: string }];
    const sent = JSON.parse(init.body);
    expect(sent.lineItems.map((l: { code: string; subtotal: number }) => [l.code, l.subtotal])).toEqual([
      ["FORENSIC_LABOUR_WEEKDAY", 340],
      ["FORENSIC_MINIMUM_CHARGE_ADJUSTMENT", 2160],
    ]);
    expect(sent.commercialParams).toMatchObject({
      overheadsPercent: 0,
      profitPercent: 0,
      contingencyPercent: 0,
      escalationPercent: 0,
      roundTo: 0,
    });
    expect(sent.subtotalExGST).toBe(2500);
  });

  it("asks for the tip fee as paid and saves it with the GST taken out", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ id: "e1" }) }));
    vi.stubGlobal("fetch", fetchMock);
    const view = open(biohazard);
    fireEvent.click(view.getByRole("button", { name: button }));
    fireEvent.change(view.getByLabelText("Visit 1 date"), { target: { value: "2026-12-07" } });
    fireEvent.change(view.getByLabelText("Visit 1 hours worked"), { target: { value: "4" } });
    fireEvent.change(view.getByLabelText("Tip fee as paid, including GST"), {
      target: { value: "160" },
    });
    fireEvent.click(view.getByRole("button", { name: "Replace estimate lines" }));
    fireEvent.click(view.getByRole("button", { name: /Save Estimate/ }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, { body: string }];
    const sent = JSON.parse(init.body);
    const tip = sent.lineItems.find((l: { code: string }) => l.code === "FORENSIC_TIP_FEE");
    expect(tip.subtotal).toBe(145.45);
  });

  it("shows labour as labour and the minimum charge on its own in the Cost Summary", () => {
    const view = open(biohazard);
    fireEvent.click(view.getByRole("button", { name: button }));
    fireEvent.change(view.getByLabelText("Visit 1 date"), { target: { value: "2026-12-07" } });
    fireEvent.change(view.getByLabelText("Visit 1 hours worked"), { target: { value: "4" } });
    fireEvent.click(view.getByRole("button", { name: "Replace estimate lines" }));
    const tab = view.getByRole("tab", { name: /Summary/i });
    fireEvent.mouseDown(tab);
    fireEvent.click(tab);

    const row = (label: string) => view.getByText(label).parentElement?.textContent;
    expect(row("Labour:")).toBe("Labour:$340.00");
    expect(row("Materials:")).toBe("Materials:$0.00");
    expect(row("Minimum charge adjustment:")).toBe("Minimum charge adjustment:$2160.00");
  });

  it("regroups an estimate saved before the fix when it is opened", () => {
    const saved = (code: string, category: string, description: string, qty: number, rate: number) => ({
      id: code, code, category, description, qty, unit: "each", rate, subtotal: qty * rate,
    });
    const view = open(biohazard, {
      id: "e1",
      status: "DRAFT",
      lineItems: [
        saved("FORENSIC_LABOUR_WEEKDAY", "Mitigation/Drying", "Labour, weekday", 4, 85),
        saved("FORENSIC_MINIMUM_CHARGE_ADJUSTMENT", "Project Management/Admin", "Minimum charge adjustment", 1, 2160),
      ],
      labourSubtotal: 2160,
      chemicalsSubtotal: 340,
    });
    const tab = view.getByRole("tab", { name: /Summary/i });
    fireEvent.mouseDown(tab);
    fireEvent.click(tab);

    const row = (label: string) => view.getByText(label).parentElement?.textContent;
    expect(row("Labour:")).toBe("Labour:$340.00");
    expect(row("Materials:")).toBe("Materials:$0.00");
    expect(row("Minimum charge adjustment:")).toBe("Minimum charge adjustment:$2160.00");
  });

  it.each([
    [0, "This adds the price-list lines to the estimate, and sets overheads"],
    [1, "This replaces all 1 line on the estimate, and sets overheads"],
    [2, "This replaces all 2 lines on the estimate, and sets overheads"],
  ])("reads as one sentence with %i lines already on the estimate", (count, sentence) => {
    const lineItems = Array.from({ length: count }, (_, i) => ({
      id: `l${i}`, category: "Contents", description: "Old line", qty: 1, unit: "each", rate: 1, subtotal: 1,
    }));
    const view = open(biohazard, { id: "e1", status: "DRAFT", lineItems });
    fireEvent.click(view.getByRole("button", { name: button }));
    expect(view.getByRole("dialog").textContent).toContain(sentence);
  });

  it("shows why a fill was refused and changes nothing", () => {
    const view = open(biohazard);
    fireEvent.click(view.getByRole("button", { name: button }));
    fireEvent.change(view.getByLabelText("Visit 1 date"), { target: { value: "2026-12-06" } });
    fireEvent.change(view.getByLabelText("Visit 1 hours worked"), { target: { value: "4" } });
    fireEvent.click(view.getByRole("button", { name: "Replace estimate lines" }));
    expect(view.getByRole("alert").textContent).toMatch(/Sunday/);
    expect(view.getByRole("dialog")).toBeTruthy();
  });
});
