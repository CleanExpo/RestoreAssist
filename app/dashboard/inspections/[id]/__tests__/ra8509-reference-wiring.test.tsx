import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// RA-8509: the NIR form is too large to render here. These guard that it feeds the
// moisture map what it needs to judge a reading, and that the job API selects it.
// The job page itself is mounted in readings-on-screen.ra8804.test.tsx.
const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

describe("RA-8509 reference readings reach the moisture map", () => {
  it("job page counts the readings on screen, not the ones it first loaded", () => {
    const page = read("app/dashboard/inspections/[id]/page.tsx");
    expect(page).toContain("moistureCount={moistureReadings.length}");
    expect(page).not.toContain("inspection.moistureReadings.length");
  });

  it("NIR form passes every field of its readings to both maps", () => {
    const form = read("components/NIRTechnicianInputForm.tsx");
    // The goals stored for the job too, or a map calls dry what the job page calls wet.
    expect(form.match(/materialTargets=\{materialTargets\}/g)).toHaveLength(2);
    expect(form).toContain("setMaterialTargets(data.inspection.dryingGoalRecord?.materialTargets)");
    expect(form.match(/readings=\{mapReadings\}/g)).toHaveLength(2);
    expect(form).toContain("const mapReadings = readingsAsPinned(moistureReadings, moistureMapPoints);");
    // All of them, references included.
    expect(form).toContain("setMoistureReadings(data.inspection.moistureReadings);");
    // Nothing swaps or trims the loaded list on its way there.
    expect(form).not.toMatch(/data\.inspection(\.moistureReadings)?\s*=[^=]/);
  });

  it("job API selects isBaseline, unit and invalidatedAt on moisture readings", () => {
    const api = read("app/api/inspections/[id]/route.ts");
    const block = api.slice(api.indexOf("moistureReadings: {"), api.indexOf("affectedAreas: {"));
    for (const field of ["isBaseline: true", "unit: true", "invalidatedAt: true", "depth: true", "mapX: true", "sketchRoomId: true"]) {
      expect(block).toContain(field);
    }
  });
});
