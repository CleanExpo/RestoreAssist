/**
 * @vitest-environment jsdom
 */
/**
 * RA-7650 — opening a saved estimate must keep its lines. The totals pass ran
 * with the empty first state and wrote it over the loaded lines, so the screen
 * showed none and the next save deleted them.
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

const saved = {
  id: "estimate-1",
  status: "DRAFT",
  version: 1,
  lineItems: [
    {
      id: "li-1",
      code: null,
      category: "Labour",
      description: "Call out",
      qty: 1,
      unit: "item",
      rate: 100,
      subtotal: 100,
    },
    {
      id: "li-2",
      code: "EQ-1",
      category: "Mitigation/Drying",
      description: "Air Mover - 2 units x 3 days",
      qty: 6,
      unit: "days",
      rate: 0,
      subtotal: 240,
    },
  ],
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("EstimationEngine with a saved estimate", () => {
  it("saves back the lines it was opened with", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => saved,
    }));
    vi.stubGlobal("fetch", fetchMock);

    const view = render(
      <EstimationEngine
        reportId="report-1"
        initialEstimateData={saved}
        onEstimateComplete={() => {}}
        onCancel={() => {}}
      />,
    );
    fireEvent.click(view.getByRole("button", { name: /Save Estimate/ }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      { body: string },
    ];
    const body = JSON.parse(init.body);
    expect(
      body.lineItems.map((li: { id: string; subtotal: number }) => [
        li.id,
        li.subtotal,
      ]),
    ).toEqual([
      ["li-1", 100],
      ["li-2", 240],
    ]);
    expect(body.equipmentSubtotal).toBe(240);
    expect(body.labourSubtotal).toBe(100);
  });
});
