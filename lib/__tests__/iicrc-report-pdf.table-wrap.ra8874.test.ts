/**
 * RA-8874: in the report PDF, long table text printed over the next column and
 * was cut off after 40 characters. Every table goes through one row helper, so
 * these checks measure what is drawn in the saved file: where each piece of
 * text starts, how wide a PDF reader makes it, and which page it lands on.
 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
import {
  generateIICRCReportPDF,
  type IICRCReportData,
} from "@/lib/generate-iicrc-report-pdf";

const FONTS = join(
  dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json")),
  "standard_fonts/",
);

/** The page margins every table sits between, and a cell's inner offset. */
const TABLE_LEFT = 48;
const TABLE_RIGHT = 547;
const CELL_INSET = 4;
/** Baselines below this sit in or against the page footer. */
const PAGE_FLOOR = 56;

/** Column widths of each section's table, as the generator lays them out. */
const TABLES: Record<string, number[]> = {
  "3": [120, 110, 70, 60, 70],
  "4": [100, 90, 65, 65, 65, 68],
  "5": [110, 100, 90, 100, 95],
  "6": [100, 65, 55, 55, 70, 90],
  "9": [170, 120, 160],
};

interface Drawn {
  page: number;
  x: number;
  y: number;
  size: number;
  right: number;
  text: string;
}

interface Band {
  page: number;
  bottom: number;
  top: number;
  fill: string;
}

/** A table cell line: its section, column and the column's right edge. */
interface Cell extends Drawn {
  section: string;
  column: number;
  edge: number;
}

async function readPdf(data: Partial<IICRCReportData>) {
  const bytes = await generateIICRCReportPDF({ id: "rep_ra8874", ...data });
  const task = getDocument({
    data: new Uint8Array(bytes),
    standardFontDataUrl: FONTS,
  });
  const pdf = await task.promise;
  const drawn: Drawn[] = [];
  const bands: Band[] = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const ops = await (await pdf.getPage(n)).getOperatorList();
    let origin = { x: 0, y: 0 };
    const saved: (typeof origin)[] = [];
    let fill = "";
    let size = 0;
    let at = { x: 0, y: 0 };
    ops.fnArray.forEach((fn: number, i: number) => {
      const args = ops.argsArray[i] as any;
      if (fn === OPS.save) saved.push({ ...origin });
      else if (fn === OPS.restore) origin = saved.pop() ?? { x: 0, y: 0 };
      else if (fn === OPS.transform)
        origin = { x: origin.x + args[4], y: origin.y + args[5] };
      else if (fn === OPS.setFillRGBColor) fill = String(args[0]);
      else if (fn === OPS.setFont) size = args[1];
      else if (fn === OPS.setTextMatrix) at = { x: args[0][4], y: args[0][5] };
      else if (fn === OPS.constructPath) {
        const [, minY, width, maxY] = args[2];
        if (Math.round(width) === TABLE_RIGHT - TABLE_LEFT)
          bands.push({
            page: n,
            bottom: origin.y + minY,
            top: origin.y + maxY,
            fill,
          });
      } else if (fn === OPS.showText) {
        const glyphs = (args[0] as any[]).filter((g) => typeof g === "object");
        const width =
          (glyphs.reduce((sum, g) => sum + g.width, 0) * size) / 1000;
        drawn.push({
          page: n,
          x: at.x,
          y: at.y,
          size,
          right: at.x + width,
          text: glyphs.map((g) => g.unicode).join(""),
        });
      }
    });
  }
  const pages = pdf.numPages;
  await task.destroy();
  return { drawn, bands, pages, cells: tableCells(drawn) };
}

/**
 * Table text is the 8pt text under a table's section heading, away from the left
 * margin (captions and footnotes start on it) and below the page header band.
 */
function tableCells(drawn: Drawn[]): Cell[] {
  let section = "";
  const cells: Cell[] = [];
  for (const d of drawn) {
    const heading = d.size === 10 ? /^SECTION (\d+[A-Z]?)/.exec(d.text) : null;
    if (heading) {
      section = heading[1];
      continue;
    }
    const widths = TABLES[section];
    if (!widths || d.size !== 8 || d.y > 800 || d.x === TABLE_LEFT) continue;
    let left = TABLE_LEFT;
    const column = widths.findIndex((width) => {
      const here = Math.abs(d.x - (left + CELL_INSET)) < 0.01;
      if (!here) left += width;
      return here;
    });
    expect(column, `"${d.text}" starts in no column`).toBeGreaterThan(-1);
    const edge =
      column === widths.length - 1 ? TABLE_RIGHT : left + widths[column];
    cells.push({ ...d, section, column, edge });
  }
  return cells;
}

const squash = (s: string) => s.replace(/\s+/g, "");

/** Everything drawn down one column of one table, spaces aside. */
function columnText(cells: Cell[], section: string, column: number): string {
  return squash(
    cells
      .filter((c) => c.section === section && c.column === column)
      .map((c) => c.text)
      .join(""),
  );
}

function expectInsideColumns(cells: Cell[]) {
  const over = cells
    .filter((c) => c.right > c.edge + 0.01)
    .map(
      (c) =>
        `section ${c.section} column ${c.column}: "${c.text}" ends at ` +
        `${c.right.toFixed(1)}, column ends at ${c.edge}`,
    );
  expect(over).toEqual([]);
}

/** No two lines of one column share the same space on a page. */
function expectNoStackedLines(cells: Cell[]) {
  const seen = new Map<string, number[]>();
  for (const c of cells) {
    if (!c.text) continue;
    const key = `${c.page}/${c.section}/${c.column}`;
    const above = seen.get(key) ?? [];
    for (const y of above)
      expect(
        Math.abs(y - c.y),
        `"${c.text}" overprints`,
      ).toBeGreaterThanOrEqual(8);
    seen.set(key, [...above, c.y]);
  }
}

/**
 * True when the drawn lines add up to the recorded value: a line break may
 * stand for one space, and no other character may be missing or changed.
 */
function addsUpTo(lines: string[], recorded: string): boolean {
  let ends = new Set([0]);
  for (const line of lines) {
    const next = new Set<number>();
    for (const at of ends) {
      if (recorded.startsWith(line, at)) next.add(at + line.length);
      if (at > 0 && recorded[at] === " " && recorded.startsWith(line, at + 1))
        next.add(at + 1 + line.length);
    }
    ends = next;
  }
  return ends.has(recorded.length);
}

/** The lines drawn for the row whose every word carries `tag`. */
const tagged = (cells: Cell[], tag: string) =>
  cells.filter((c) => c.text.includes(tag));

/** A long cell value whose every word names its row. */
const words = (tag: string, count: number) =>
  Array.from({ length: count }, (_, i) => `${tag}w${i}`).join(" ");

const reading = (location: string, extra: Record<string, unknown> = {}) => ({
  location,
  material: "plasterboard",
  surfaceType: "plasterboard",
  moistureLevel: 31.2,
  unit: "%",
  date: "2026-09-30T00:00:00.000Z",
  ...extra,
});

const LONG_LOCATION =
  "Living room timber flooring, centre of the room beside the sliding door to the rear deck";
const LONG_MATERIAL =
  "Engineered oak timber boards over particleboard sheet subfloor";

describe("RA-8874: report PDF table text stays inside its column", () => {
  it("wraps a long location and material, grows the row and keeps every word", async () => {
    const { cells, bands } = await readPdf({
      moistureReadings: [
        reading(`R0 ${LONG_LOCATION}`, { material: LONG_MATERIAL }),
        reading(`R1 ${LONG_LOCATION}`, { material: LONG_MATERIAL }),
        reading("R2 Hallway"),
      ],
    });

    expectInsideColumns(cells);
    expectNoStackedLines(cells);
    expect(columnText(cells, "4", 0)).toBe(
      squash(
        `Location / Room R0 ${LONG_LOCATION} R1 ${LONG_LOCATION} R2 Hallway`,
      ),
    );
    expect(columnText(cells, "4", 1)).toContain(squash(LONG_MATERIAL));

    const section = cells.filter((c) => c.section === "4");
    const top = (text: string) =>
      section.find((c) => c.text.startsWith(text))!.y;
    const second = section.filter(
      (c) => c.column === 0 && c.y <= top("R1") && c.y > top("R2"),
    );
    expect(second.length).toBeGreaterThan(1);
    // The next row starts below the last line of the wrapped one.
    expect(top("R2")).toBeLessThanOrEqual(
      Math.min(...second.map((c) => c.y)) - 8,
    );
    // The shaded band of the second row covers all of its lines.
    const band = bands.find(
      (b) => b.fill === "#f0f5fa" && b.bottom <= top("R1") && b.top > top("R1"),
    );
    expect(band, "shaded band behind the second row").toBeDefined();
    for (const line of second) expect(line.y - 2).toBeGreaterThan(band!.bottom);
    // A full date still prints on one line.
    expect(section.filter((c) => c.column === 5).map((c) => c.text)).toContain(
      "30 September 2026",
    );
  });

  it("holds long text in its column in every table the row helper draws", async () => {
    const brand = "Meridian Industrial Low Grain Refrigerant Dehumidifier 9000";
    const place =
      "Upstairs rumpus room, behind the built-in entertainment unit";
    const { cells } = await readPdf({
      scopeAreas: [
        { roomName: LONG_LOCATION, material: LONG_MATERIAL, area: 12 },
      ],
      moistureReadings: [reading("Study")],
      equipmentSelection: [
        { type: brand, brand, serial: "SN 0042", location: place },
      ],
      psychrometricReadings: [
        { location: place, temperature: 24, relativeHumidity: 61 },
      ],
    });

    expect([...new Set(cells.map((c) => c.section))]).toEqual([
      "3",
      "4",
      "5",
      "6",
      "9",
    ]);
    expectInsideColumns(cells);
    expectNoStackedLines(cells);
    expect(columnText(cells, "3", 0)).toContain(squash(LONG_LOCATION));
    expect(columnText(cells, "3", 1)).toContain(squash(LONG_MATERIAL));
    expect(columnText(cells, "5", 0)).toContain(squash(brand));
    expect(columnText(cells, "5", 1)).toContain(squash(brand));
    expect(columnText(cells, "5", 3)).toContain(squash(place));
    expect(columnText(cells, "6", 0)).toContain(squash(place));
    // Section 9 prints only catalogued materials and fixed labels.
    expect(columnText(cells, "9", 2)).toContain(
      squash("Starting guide only, not a standard"),
    );
  });

  it("keeps every recorded space when a value wraps", async () => {
    for (const recorded of [
      // Two spaces inside a run that is itself wider than the column.
      "LONGLOCATIONPREFIXAB  CD",
      "Rear  wall   behind the    pantry, left of the  sliding door to the deck",
      `Bay${" ".repeat(90)}end`,
    ]) {
      const { cells } = await readPdf({
        moistureReadings: [reading(recorded)],
      });
      expectInsideColumns(cells);
      expectNoStackedLines(cells);
      const [heading, ...lines] = cells
        .filter((c) => c.section === "4" && c.column === 0)
        .map((c) => c.text);
      expect(heading).toBe("Location / Room");
      expect(lines.length, recorded).toBeGreaterThan(1);
      expect(addsUpTo(lines, recorded), JSON.stringify(lines)).toBe(true);
    }
  });

  it("breaks a single unbroken word that is wider than its column", async () => {
    // "AV" pairs kern: a measure that counts kerning reads narrower than the
    // text pdf-lib actually draws.
    const location = "AV".repeat(45);
    const serial = `SN${"0123456789".repeat(8)}END`;
    const { cells } = await readPdf({
      moistureReadings: [reading(location)],
      equipmentSelection: [{ type: "Dehumidifier", serial }],
    });

    expectInsideColumns(cells);
    expectNoStackedLines(cells);
    expect(columnText(cells, "4", 0)).toBe(`Location/Room${location}`);
    expect(columnText(cells, "5", 2)).toBe(`SerialNo.${serial}`);
  });

  it("keeps an empty cell's column and a normal row height", async () => {
    const { cells } = await readPdf({
      moistureReadings: [reading("", { material: "carpet" })],
      psychrometricReadings: [{ location: "Alpha" }, {}, { location: "Bravo" }],
    });

    expectInsideColumns(cells);
    // The row with no location still prints its material in the material column.
    expect(columnText(cells, "4", 1)).toBe("Materialcarpet");
    const y = (text: string) => cells.find((c) => c.text === text)!.y;
    // One-line rows are 19pt apart, including the row with nothing in it.
    expect(y("Alpha") - y("Bravo")).toBeCloseTo(38, 5);
  });

  it("moves a wrapped row whole to the next page when it would not fit", async () => {
    const tags = Array.from({ length: 40 }, (_, i) => `Q${100 + i}`);
    const { cells, pages } = await readPdf({
      moistureReadings: tags.map((tag) => reading(words(tag, 9))),
    });

    expectInsideColumns(cells);
    expectNoStackedLines(cells);
    expect(pages).toBeGreaterThan(1);
    for (const c of cells)
      expect(c.y, `"${c.text}" is in the footer`).toBeGreaterThanOrEqual(
        PAGE_FLOOR,
      );

    const rows = tags.map((tag) => tagged(cells, tag));
    for (const [i, lines] of rows.entries()) {
      expect(squash(lines.map((c) => c.text).join(""))).toBe(
        squash(words(tags[i], 9)),
      );
      expect([...new Set(lines.map((c) => c.page))], tags[i]).toHaveLength(1);
    }
    // At least one row had room to start on the page above and was moved whole.
    const movedWithRoomToStart = rows.some((lines, i) => {
      if (i === 0 || lines[0].page === rows[i - 1][0].page) return false;
      const lastAbove = Math.min(...rows[i - 1].map((c) => c.y));
      return lastAbove - 19 >= PAGE_FLOOR;
    });
    expect(movedWithRoomToStart).toBe(true);
  });

  it("splits only a row taller than a whole page, losing nothing", async () => {
    const huge = words("T", 700);
    const { cells, pages } = await readPdf({
      moistureReadings: [reading(huge), reading("Hallway")],
    });

    expectInsideColumns(cells);
    expectNoStackedLines(cells);
    expect(pages).toBeGreaterThan(2);
    for (const c of cells)
      expect(c.y, `"${c.text}" is in the footer`).toBeGreaterThanOrEqual(
        PAGE_FLOOR,
      );
    expect(columnText(cells, "4", 0)).toBe(
      squash(`Location / Room ${huge} Hallway`),
    );
  });
});
