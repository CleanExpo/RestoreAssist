import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// RA-8509: the job page and the NIR form are too large to render here. These
// guard that both feed the moisture map what it needs to judge a reading, and
// that the job API selects it. The behaviour itself is tested on the map component.
const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

describe("RA-8509 reference readings reach the moisture map", () => {
  it("job page judges its readings with the job's goals and passes both to the map", () => {
    const page = read("app/dashboard/inspections/[id]/page.tsx");
    expect(page).toMatch(/judgeScreenReadings\(moistureReadings, materialTargets\)/);
    expect(page).toMatch(/<MoistureMappingCanvas[\s\S]*?materialTargets=\{materialTargets\}[\s\S]*?\/>/);
  });

  it("job page counts the readings on screen, not the ones it first loaded", () => {
    const page = read("app/dashboard/inspections/[id]/page.tsx");
    expect(page).toContain("moistureCount={moistureReadings.length}");
    expect(page).not.toContain("inspection.moistureReadings.length");
  });

  it("a failed delete puts back only the reading that was removed", () => {
    const page = read("app/dashboard/inspections/[id]/page.tsx");
    const remove = page.slice(page.indexOf("const handleDeleteMoisture"));
    expect(remove.slice(0, remove.indexOf("\n  };"))).not.toContain("setMoistureReadings(inspection!");
  });

  it("NIR form passes every field of its readings to both maps", () => {
    const form = read("components/NIRTechnicianInputForm.tsx");
    // The goals stored for the job too, or a map calls dry what the job page calls wet.
    expect(form.match(/materialTargets=\{materialTargets\}/g)).toHaveLength(2);
    expect(form).toContain("setMaterialTargets(data.inspection.dryingGoalRecord?.materialTargets)");
    expect(form.match(/readings=\{moistureReadings\.map\(\(r\) => \(\{ \.\.\.r, notes: null \}\)\)\}/g)).toHaveLength(2);
  });

  it("job API selects isBaseline, unit and invalidatedAt on moisture readings", () => {
    const api = read("app/api/inspections/[id]/route.ts");
    const block = api.slice(api.indexOf("moistureReadings: {"), api.indexOf("affectedAreas: {"));
    for (const field of ["isBaseline: true", "unit: true", "invalidatedAt: true", "depth: true", "mapX: true", "sketchRoomId: true"]) {
      expect(block).toContain(field);
    }
  });
});
