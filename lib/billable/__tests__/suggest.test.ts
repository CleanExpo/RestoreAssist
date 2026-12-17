/**
 * Gap sweep 17/12/2026, item 1 — suggested lines are built from visits and
 * units at the business's own rates. A missing rate is null, never $0.
 */
import { describe, expect, it } from "vitest";
import { buildBillableSuggestions } from "../suggest";

const BNE = "Australia/Brisbane";
const ASAT = new Date("2026-12-18T02:00:00Z"); // 12:00 Fri 18 Dec Brisbane

const pricing = {
  qualifiedTechnicianNormalHours: 95,
  qualifiedTechnicianSaturday: 130,
  airMoverCentrifugalDailyRate: 40,
  dehumidifierLGRDailyRate: 120,
};

describe("buildBillableSuggestions", () => {
  it("prices labour per day type and hire days per unit, with partial removal", () => {
    const out = buildBillableSuggestions({
      country: "AU",
      timeZone: BNE,
      asAt: ASAT,
      pricing,
      visits: [
        // Mon 14 Dec 08:00-10:20 Brisbane: 2h20 -> 2.5h
        { visitNumber: 1, arrivedAt: new Date("2026-12-13T22:00:00Z"), departedAt: new Date("2026-12-14T00:20:00Z") },
        // Tue 15 Dec 09:00-09:40: 0.75h
        { visitNumber: 2, arrivedAt: new Date("2026-12-14T23:00:00Z"), departedAt: new Date("2026-12-14T23:40:00Z") },
        // Sat 12 Dec 09:00-10:00: 1h at the Saturday rate
        { visitNumber: 3, arrivedAt: new Date("2026-12-11T23:00:00Z"), departedAt: new Date("2026-12-12T00:00:00Z") },
      ],
      units: [
        // Placed Mon, removed Wed: 2 days.
        { id: "u1", equipmentType: "AIR_MOVER_CENTRIFUGAL", unitLabel: "AM-1", placedAt: new Date("2026-12-13T22:30:00Z"), removedAt: new Date("2026-12-15T23:00:00Z") },
        // Placed Mon, still on site at Fri: 4 days.
        { id: "u2", equipmentType: "AIR_MOVER_CENTRIFUGAL", unitLabel: "AM-2", placedAt: new Date("2026-12-13T22:30:00Z"), removedAt: null },
        // Placed Mon, removed Tue: 1 day.
        { id: "u3", equipmentType: "DEHUMIDIFIER_LGR", unitLabel: "DH-1", placedAt: new Date("2026-12-13T22:30:00Z"), removedAt: new Date("2026-12-14T23:30:00Z") },
      ],
    });

    const byKey = Object.fromEntries(out.lines.map((l) => [l.key, l]));
    expect(byKey["labour:weekday"]).toMatchObject({ quantity: 3.25, unitPriceCents: 9500, subtotalCents: 30875, gstRatePercent: 10 });
    expect(byKey["labour:saturday"]).toMatchObject({ quantity: 1, unitPriceCents: 13000, subtotalCents: 13000 });
    expect(byKey["equipment:AIR_MOVER_CENTRIFUGAL"]).toMatchObject({ quantity: 6, unit: "days", unitPriceCents: 4000, subtotalCents: 24000 });
    expect(byKey["equipment:AIR_MOVER_CENTRIFUGAL"].description).toContain("2 units (AM-1, AM-2)");
    expect(byKey["equipment:DEHUMIDIFIER_LGR"]).toMatchObject({ quantity: 1, subtotalCents: 12000 });
    expect(out.unitsStillOnSite).toBe(1);
    expect(out.skipped).toEqual([]);
  });

  it("a rate that is not set comes back with no price, never $0", () => {
    const out = buildBillableSuggestions({
      country: "AU",
      timeZone: BNE,
      asAt: ASAT,
      pricing: { qualifiedTechnicianNormalHours: 95 },
      visits: [],
      units: [{ id: "u1", equipmentType: "HEPA_VACUUM", unitLabel: "HV-1", placedAt: new Date("2026-12-14T22:00:00Z"), removedAt: null }],
    });
    expect(out.lines[0]).toMatchObject({ key: "equipment:HEPA_VACUUM", unitPriceCents: null, subtotalCents: null });
  });

  it("uses the business's country for GST and skips what it cannot price honestly", () => {
    const out = buildBillableSuggestions({
      country: "NZ",
      timeZone: "Pacific/Auckland",
      asAt: ASAT,
      pricing,
      visits: [{ visitNumber: 1, arrivedAt: null, departedAt: null }],
      units: [{ id: "u1", equipmentType: "MYSTERY_BOX", unitLabel: "X-1", placedAt: new Date("2026-12-14T22:00:00Z"), removedAt: null }],
    });
    expect(out.lines).toEqual([]);
    expect(out.skipped.map((s) => s.reason)).toEqual(["visit_times_missing", "unknown_equipment_type"]);

    const nz = buildBillableSuggestions({
      country: "NZ",
      timeZone: "Pacific/Auckland",
      asAt: ASAT,
      pricing,
      visits: [],
      units: [{ id: "u1", equipmentType: "DEHUMIDIFIER_LGR", unitLabel: "DH-1", placedAt: new Date("2026-12-14T22:00:00Z"), removedAt: new Date("2026-12-15T22:00:00Z") }],
    });
    expect(nz.lines[0].gstRatePercent).toBe(15);
  });

  it("no pricing at all suggests quantities with no prices", () => {
    const out = buildBillableSuggestions({
      country: "AU",
      timeZone: BNE,
      asAt: ASAT,
      pricing: null,
      visits: [{ visitNumber: 1, arrivedAt: new Date("2026-12-14T22:00:00Z"), departedAt: new Date("2026-12-14T23:00:00Z") }],
      units: [],
    });
    expect(out.lines[0]).toMatchObject({ quantity: 1, unitPriceCents: null });
  });
});
