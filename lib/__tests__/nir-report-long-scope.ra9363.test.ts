import { expect, it, vi } from "vitest";

/** Everything written, with the page and height it was written at. */
const written: Array<{ text: string; page: number; y: number }> = [];
vi.mock("jspdf", async (importOriginal) => {
  const real = await importOriginal<typeof import("jspdf")>();
  class Recorded extends real.jsPDF {
    constructor(...args: ConstructorParameters<typeof real.jsPDF>) {
      super(...args);
      const write = this.text.bind(this) as (...a: unknown[]) => this;
      this.text = ((text: string | string[], x: number, y: number, ...rest: unknown[]) => {
        [text].flat().forEach((line, i) => written.push({ text: line, page: this.getCurrentPageInfo().pageNumber, y: y + i * 4 }));
        return write(text, x, y, ...rest);
      }) as typeof this.text;
    }
  }
  return { ...real, jsPDF: Recorded, default: Recorded };
});

import { generateNIRPDF } from "../nir-report-generation";

it("a scope line naming many rooms carries on over the page, condition first", async () => {
  const rooms = Array.from({ length: 90 }, (_, i) => `North Wing - Level 2 - Hotel Room ${i + 1} (12 m²)`);
  await generateNIRPDF({
    id: "i1", inspectionNumber: "NIR-1", status: "SUBMITTED", propertyAddress: "1 Test St", propertyPostcode: "4000",
    inspectionDate: new Date(0), createdAt: new Date(0), updatedAt: new Date(0), completedAt: null, technicianName: "T",
    environmentalData: null, moistureReadings: [], affectedAreas: [], classifications: [], costEstimates: [], photos: [], floorPlans: [],
    scopeItems: [{
      id: "s1", itemType: "remove_carpet", quantity: 1080, unit: "m²", isRequired: true, isSelected: true,
      description: `Remove Affected Carpet only if a reference reading confirms it needs removing: ${rooms.join(", ")}`,
      justification: "Carpet.",
    }],
  } as never);
  const all = written.map((w) => w.text).join(" ").replace(/\s+/g, " ");
  for (const room of rooms) expect(all).toContain(room);
  expect(written.every((w) => w.y <= 297 - 10)).toBe(true);
  const start = written.find((w) => w.text.includes("Remove Affected Carpet only if"));
  const quantity = written.find((w) => w.text.includes("Quantity: 1080"));
  expect(quantity!.page).toBeGreaterThan(start!.page);
});
