// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
/**
 * Gap sweep 17/12/2026, item 1 — placing and removing hire units from the
 * visit form sends exactly what the server owns the rules for.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { EquipmentUnitsField } from "../EquipmentUnitsField";

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
let calls: { url: string; init?: RequestInit }[] = [];

beforeEach(() => {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith("/equipment-units")) {
        return json({
          data: [{ id: "unit_1", unitLabel: "AM-1", equipmentType: "AIR_MOVER_AXIAL", placedAt: "2026-12-14T22:00:00Z", removedAt: null, placedVisitNumber: 1, removedVisitNumber: null }],
        });
      }
      if (init?.method === "POST") return json({ data: { id: "unit_2" } }, 201);
      if (init?.method === "PATCH") return json({ data: { id: "unit_1" } });
      return json({}, 404);
    }),
  );
});

describe("EquipmentUnitsField", () => {
  it("places a unit with its label and type, and removes one on site", async () => {
    render(<EquipmentUnitsField inspectionId="insp_1" visitId="v2" />);
    await screen.findByText("AM-1");

    fireEvent.change(screen.getByLabelText("Unit label or asset tag"), { target: { value: " DH-3 " } });
    fireEvent.change(screen.getByLabelText("Type"), { target: { value: "DEHUMIDIFIER_LGR" } });
    fireEvent.click(screen.getByRole("button", { name: "Place unit" }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === "POST")).toBe(true));
    const post = calls.find((c) => c.init?.method === "POST")!;
    expect(post.url).toBe("/api/inspections/insp_1/visits/v2/equipment");
    expect(JSON.parse(String(post.init!.body))).toEqual({ unitLabel: "DH-3", equipmentType: "DEHUMIDIFIER_LGR" });

    fireEvent.click(screen.getByRole("button", { name: "Remove unit AM-1 from site" }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === "PATCH")).toBe(true));
    const patch = calls.find((c) => c.init?.method === "PATCH")!;
    expect(patch.url).toBe("/api/inspections/insp_1/visits/v2/equipment/unit_1");
    expect(JSON.parse(String(patch.init!.body))).toEqual({ removed: true });
  });

  it("shows the server's refusal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) =>
        init?.method === "POST"
          ? json({ error: { message: "Unit DH-3 is already on site. Remove it before placing it again." } }, 409)
          : json({ data: [] }),
      ),
    );
    render(<EquipmentUnitsField inspectionId="insp_1" visitId="v2" />);
    await screen.findByText("No units recorded on site.");
    fireEvent.change(screen.getByLabelText("Unit label or asset tag"), { target: { value: "DH-3" } });
    fireEvent.click(screen.getByRole("button", { name: "Place unit" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("already on site");
  });
});
