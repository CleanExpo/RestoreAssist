/**
 * RA-8847 changes what a client's report link carries. It does not change how
 * the office document prints moisture readings: which units count as moisture
 * content, the goal and status of each row, and the column heading. Any change
 * to those belongs to RA-8855, which owns the expected values below.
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
].map((r) => ({
  ...r,
  material: "plasterboard",
  surfaceType: "plasterboard",
  // Keys only a client copy reads. A stored office row that happens to carry
  // them changes nothing.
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

/** What is drawn after a row's location and material, up to the next row. The font leaves a dash out. */
function row(text: string[], location: string): string[] {
  const at = text.indexOf(location);
  expect(at, location).toBeGreaterThan(-1);
  const rest = text.slice(at + 2, at + 5);
  const next = rest.findIndex((t) => t.startsWith("Wall ") || t.startsWith("Drying goal"));
  return next === -1 ? rest : rest.slice(0, next);
}

describe("the office report prints moisture readings as it did before RA-8847", () => {
  // RA-9363: not every row is a percentage, so the unit sits with the figure.
  it("heads the column without a unit", async () => {
    const text = await officeText();
    expect(text).toContain("Reading");
    expect(text).not.toContain("Reading (%)");
  });

  it("keeps the reading, threshold and status of every unit", async () => {
    const text = await officeText();
    const rows = Object.fromEntries(
      READINGS.map((r) => [r.location, row(text, r.location)]),
    );
    // RA-9363: a row is judged only when the sign-off could judge it. Once one
    // reading names its meter scale, a row that doesn't could be on either, and
    // humidity, temperature and a bare percent sign (RA-8855) are never moisture. The PDF font
    // drops the "at most" sign in front of each threshold.
    expect(rows).toEqual({
      "Wall none": ["41%"],
      "Wall mc": ["42%", "1.5%", "ABOVE GOAL"],
      "Wall sign": ["43%"],
      "Wall rh": ["44 RH"],
      "Wall temp": ["45 CELSIUS"],
      "Wall base": ["9%"],
    });
    expect(text.join("\n")).not.toContain("ZQX");
  });

  it("prints a saved percentage once, and a zero as a zero (RA-9363)", async () => {
    const saved = (location: string, moistureLevel: unknown) => ({ location, material: "timber", moistureLevel });
    const text = drawnText(
      await generateIICRCReportPDF({
        id: "rep_1", title: "Water damage report",
        moistureReadings: [saved("Wall text", "40%"), saved("Wall zero", 0), saved("Wall slip", "1garbage")],
      }),
    );
    expect([row(text, "Wall text")[0], row(text, "Wall zero")[0]]).toEqual(["40%", "0%"]);
    expect(row(text, "Wall slip")).not.toContain("WITHIN GOAL");
  });
});
