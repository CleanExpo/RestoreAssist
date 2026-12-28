/**
 * How the office report prints moisture figures kept in the report's own JSON:
 * each in its own unit, and only a moisture reading gets a goal and a verdict
 * (RA-8804, which settles RA-8855).
 */
import { describe, expect, it } from "vitest";
import { inflateSync } from "zlib";
import { generateIICRCReportPDF } from "@/lib/generate-iicrc-report-pdf";

/** The strings drawn on the pages of a pdf-lib document, in drawing order. */
function drawnText(bytes: Uint8Array): string[] {
  const buf = Buffer.from(bytes);
  const out: string[] = [];
  let idx = buf.indexOf("stream");
  while (idx !== -1) {
    let start = idx + "stream".length;
    if (buf[start] === 0x0d) start++;
    if (buf[start] === 0x0a) start++;
    const end = buf.indexOf("endstream", start);
    if (end === -1) break;
    try {
      const content = inflateSync(buf.subarray(start, end)).toString("latin1");
      for (const m of content.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) {
        out.push(Buffer.from(m[1], "hex").toString("latin1"));
      }
    } catch {
      /* not a Flate stream */
    }
    idx = buf.indexOf("stream", end + "endstream".length);
  }
  return out;
}

/** One reading per unit, each with its own figure so a row can be picked out. */
const READINGS = [
  { location: "Wall none", moistureLevel: 41, unit: null },
  { location: "Wall mc", moistureLevel: 42, unit: "PERCENT_MC" },
  { location: "Wall sign", moistureLevel: 43, unit: "%" },
  { location: "Wall rh", moistureLevel: 44, unit: "RH" },
  { location: "Wall temp", moistureLevel: 45, unit: "CELSIUS" },
  { location: "Wall base", moistureLevel: 9, unit: "%", isBaseline: true },
  { location: "Wall ref", moistureLevel: 0, unit: "WME", isBaseline: true, material: "brick" },
].map((r) => ({
  material: "plasterboard",
  ...r,
  surfaceType: r.material ?? "plasterboard",
  // Only rows judged from the job's own readings may say these. A stored row
  // that happens to carry them changes nothing.
  readingText: "ZQXreading",
  goalText: "ZQXgoal",
  status: "ZQXstatus",
}));

async function officeText(): Promise<string[]> {
  return drawnText(
    await generateIICRCReportPDF({
      id: "rep_1",
      title: "Water damage report",
      moistureReadings: READINGS,
    }),
  );
}

/** Reading, threshold and status as drawn after a row's location and material. */
function row(text: string[], location: string): string[] {
  const at = text.indexOf(location);
  expect(at, location).toBeGreaterThan(-1);
  return text.slice(at + 2, at + 5);
}

describe("the office report prints each stored moisture figure in its own unit", () => {
  it("keeps the reading, threshold and status of every unit", async () => {
    const text = await officeText();
    expect(text).toContain("Reading");
    const rows = Object.fromEntries(READINGS.map((r) => [r.location, row(text, r.location)]));
    // The PDF font drops the "at most" sign in front of each threshold.
    expect(rows).toEqual({
      "Wall none": ["41%", "1.5%", "ABOVE GOAL"],
      "Wall mc": ["42% MC", "1.5% MC", "ABOVE GOAL"],
      "Wall sign": ["43%", expect.anything(), expect.anything()],
      "Wall rh": ["44% RH", expect.anything(), expect.anything()],
      "Wall temp": [expect.stringMatching(/^45 .*C$/), expect.anything(), expect.anything()],
      "Wall base": ["9%", expect.anything(), expect.anything()],
      // A real zero is a figure, not a missing one.
      "Wall ref": ["0% WME", "0% WME", "REFERENCE"],
    });
    for (const name of ["Wall sign", "Wall base", "Wall rh", "Wall temp"]) {
      expect(rows[name].join(" ")).not.toMatch(/ABOVE|WITHIN|MONITORING|1\.5/);
    }
    expect(text.join("\n")).not.toContain("ZQX");
  });
});
