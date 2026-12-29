/** RA-8804: the exported PDF prints each drying goal as it was set. */
import { expect, it } from "vitest";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { judgeReadings, printedReading } from "@/lib/moisture/judged-readings";
import { generateNIRPDF, type NirReportInspectionData } from "../nir-report-generation";

it("keeps the limit's sign, which the PDF's own font has no letter for", async () => {
  const taken = { location: "Hall", surfaceType: "timber", depth: "Surface", unit: "WME", isBaseline: false, invalidatedAt: null, sketchRoomId: null, mapX: null, mapY: null };
  const { readings } = judgeReadings([
    { ...taken, id: "a", moistureLevel: 16, recordedAt: "2026-12-01T00:00:00Z" },
    { ...taken, id: "b", moistureLevel: 30, recordedAt: "2026-12-02T00:00:00Z" },
  ]);
  const pdf = await generateNIRPDF({
    id: "i1",
    inspectionNumber: "NIR-1",
    propertyAddress: "1 Test St",
    propertyPostcode: "4000",
    status: "DRAFT",
    inspectionDate: new Date("2026-12-01T00:00:00Z"),
    classifications: [],
    affectedAreas: [],
    scopeItems: [],
    costEstimates: [],
    photos: [],
    floorPlans: [],
    environmentalData: null,
    moistureReadings: readings.map((r) => ({ ...r.row, ...printedReading(r) })),
  } as unknown as NirReportInspectionData);
  const doc = await getDocument({ data: new Uint8Array(pdf), useSystemFonts: true }).promise;
  const words: string[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const { items } = await (await doc.getPage(n)).getTextContent();
    words.push(...items.flatMap((item) => ("str" in item ? item.str.split(/\s+/).filter(Boolean) : [])));
  }
  const text = words.join(" ");
  expect(text).toContain("16% WME (Surface), goal <=19% WME, WITHIN GOAL");
  expect(text).toContain("30% WME (Surface), goal <=19% WME, ABOVE GOAL");
});
