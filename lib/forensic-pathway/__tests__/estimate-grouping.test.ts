import { describe, expect, it } from "vitest";
import {
  computeEstimateTotals,
  minimumChargeSubtotal,
  type EstimateTotals,
} from "@/lib/estimate/totals";
import {
  forensicEstimateLines,
  parseForensicFill,
  type ForensicFillForm,
} from "@/lib/forensic-pathway/estimate-fill";

// RA-9013. Which subtotal each price-list line is added to.
// 2026-12-05 is a Saturday, 2026-12-07 a Monday.
const everyLine: ForensicFillForm = {
  visits: [
    { date: "2026-12-05", hours: "10", callOutHours: "1.5" },
    { date: "2026-12-07", hours: "12", callOutHours: "" },
  ],
  chemicalsQty: "1",
  foggerQty: "1",
  ozoneQty: "1",
  materialsQty: "1",
  afdDays: "2",
  afdFilterQty: "1",
  dehumidifierDays: "2",
  tipFee: "160.00",
};
const underMinimum: ForensicFillForm = {
  visits: [{ date: "2026-12-07", hours: "4", callOutHours: "" }],
  chemicalsQty: "",
  foggerQty: "",
  ozoneQty: "",
  materialsQty: "",
  afdDays: "",
  afdFilterQty: "",
  dehumidifierDays: "",
  tipFee: "160.00",
};

const EXPECTED: Record<string, keyof EstimateTotals> = {
  FORENSIC_CALL_OUT: "labourSubtotal",
  FORENSIC_LABOUR_WEEKDAY: "labourSubtotal",
  FORENSIC_LABOUR_SATURDAY: "labourSubtotal",
  FORENSIC_AFD_HIRE: "equipmentSubtotal",
  FORENSIC_DEHUMIDIFIER_HIRE: "equipmentSubtotal",
  FORENSIC_FOGGER: "equipmentSubtotal",
  FORENSIC_OZONE: "equipmentSubtotal",
  FORENSIC_CHEMICALS: "chemicalsSubtotal",
  FORENSIC_MATERIALS: "chemicalsSubtotal",
  FORENSIC_AFD_FILTER: "chemicalsSubtotal",
  // Held with materials so no markup is added to it; shown on its own row.
  FORENSIC_MINIMUM_CHARGE_ADJUSTMENT: "chemicalsSubtotal",
  FORENSIC_TIP_FEE: "wasteSubtotal",
};
const CATEGORY_TOTALS: (keyof EstimateTotals)[] = [
  "labourSubtotal",
  "equipmentSubtotal",
  "chemicalsSubtotal",
  "subcontractorSubtotal",
  "travelSubtotal",
  "wasteSubtotal",
];

const linesFor = (form: ForensicFillForm) =>
  forensicEstimateLines(parseForensicFill(form));
const bothJobs = () => [...linesFor(everyLine), ...linesFor(underMinimum)];

describe("price-list lines in the cost summary (RA-9013)", () => {
  it("the two jobs between them cover every price-list line", () => {
    expect([...new Set(bothJobs().map((l) => l.code))].sort()).toEqual(
      Object.keys(EXPECTED).sort(),
    );
  });

  it.each(Object.keys(EXPECTED))("adds %s to the right subtotal", (code) => {
    const line = bothJobs().find((l) => l.code === code)!;
    const { totals } = computeEstimateTotals([line], null, {}, 10);
    expect(CATEGORY_TOTALS.filter((key) => totals[key] !== 0)).toEqual([
      EXPECTED[code],
    ]);
  });

  it("reports the minimum charge adjustment so the screen can show it apart from materials", () => {
    const lines = linesFor(underMinimum);
    expect(minimumChargeSubtotal(lines, null)).toBe(2160);
    expect(computeEstimateTotals(lines, null, {}, 10).totals).toMatchObject({
      labourSubtotal: 340,
      chemicalsSubtotal: 2160,
      wasteSubtotal: 145.45,
    });
    expect(minimumChargeSubtotal(linesFor(everyLine), null)).toBe(0);
  });

  it("leaves other lines grouped as before", () => {
    const lines = [
      {
        category: "Mitigation/Drying",
        description: "Plastic sheeting",
        qty: 1,
        rate: 10,
      },
      {
        category: "Specialist Services",
        description: "Fogger",
        qty: 1,
        rate: 20,
      },
      {
        category: "Project Management/Admin",
        description: "Minimum charge adjustment",
        qty: 1,
        rate: 30,
      },
    ];
    expect(computeEstimateTotals(lines, null, {}, 10).totals).toMatchObject({
      chemicalsSubtotal: 10,
      subcontractorSubtotal: 20,
      labourSubtotal: 30,
    });
    expect(minimumChargeSubtotal(lines, null)).toBe(0);
  });
});
