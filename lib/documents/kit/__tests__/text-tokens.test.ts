import { describe, expect, it } from "vitest";
import { PDFDocument, StandardFonts } from "pdf-lib";
import {
  compareTokenMultisets,
  pdfTokens,
  sequenceMismatch,
  stripFurniture,
  stripNewLabels,
  type FurnitureRun,
} from "../testing/text-tokens";
import { SYNTHETIC_JOB } from "../testing/synthetic-job";

/** Lines a renderer would draw for the synthetic job, in section order. */
function jobLines(job = SYNTHETIC_JOB): string[] {
  return [
    ...job.sections.flatMap((s) => [s.heading, s.body]),
    `Total ex GST ${job.totals.exGst}`,
    `GST ${job.totals.gst}`,
    `Total inc GST ${job.totals.incGst}`,
  ];
}

async function drawPdf(lines: string[], opts: { label?: string; pages?: number } = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const pages = opts.pages ?? 1;
  const perPage = Math.ceil(lines.length / pages);
  for (let p = 0; p < pages; p++) {
    const page = doc.addPage([595, 842]);
    let y = 800;
    if (opts.label && p === 0) {
      page.drawText(opts.label, { x: 40, y, size: 9, font });
      y -= 16;
    }
    for (const line of lines.slice(p * perPage, (p + 1) * perPage)) {
      page.drawText(line, { x: 40, y, size: 9.5, font });
      y -= 14;
    }
    page.drawText(`Page ${p + 1} of ${pages}`, { x: 40, y: 20, size: 7.5, font });
  }
  return doc.save();
}

const PAGE_COUNTER: FurnitureRun = [/Page/, /\d+/, /of/, /\d+/];
const FURNITURE = [PAGE_COUNTER];
const LABELS = ["PRELIMINARY"];

async function baseTokens(lines = jobLines()): Promise<string[]> {
  return stripFurniture(await pdfTokens(await drawPdf(lines)), FURNITURE);
}

async function kitTokens(lines = jobLines(), pages = 2): Promise<string[]> {
  const drawn = await pdfTokens(await drawPdf(lines, { pages, label: "PRELIMINARY" }));
  return stripNewLabels(stripFurniture(drawn, FURNITURE), LABELS);
}

describe("RA-9029 text-unchanged helper (AC-1)", () => {
  it("an old and a kit render with the same words compare equal, ignoring the page counter and the new label", async () => {
    expect(compareTokenMultisets(await baseTokens(), await kitTokens())).toEqual({
      equal: true,
      missing: {},
      extra: {},
    });
  });

  it("catches one planted digit in a total", async () => {
    const planted = jobLines().map((l) => l.replace("$1,364.00", "$1,364.01"));
    const diff = compareTokenMultisets(await baseTokens(), await kitTokens(planted));
    expect(diff.equal).toBe(false);
    expect(diff.missing).toEqual({ "$1,364.00": 1 });
    expect(diff.extra).toEqual({ "$1,364.01": 1 });
  });

  it("catches a dropped word and a repeated word", () => {
    const base = ["Two", "dehumidifiers", "were", "placed"];
    expect(compareTokenMultisets(base, ["Two", "dehumidifiers", "placed"]).missing).toEqual({ were: 1 });
    expect(compareTokenMultisets(base, [...base, "placed"]).extra).toEqual({ placed: 1 });
  });

  it("refuses empty evidence instead of reporting a match", () => {
    expect(() => compareTokenMultisets([], [])).toThrow(/empty token list/);
    expect(() => compareTokenMultisets(["a"], [])).toThrow(/empty token list/);
    expect(() => compareTokenMultisets([], ["a"])).toThrow(/empty token list/);
  });

  it("a word spelled __proto__ is counted like any other word", () => {
    const diff = compareTokenMultisets(["__proto__", "a"], ["a"]);
    expect(diff.equal).toBe(false);
    expect(Object.keys(diff.missing)).toEqual(["__proto__"]);
  });

  it("a page-counter run is removed, but the same words in body text are kept", () => {
    expect(stripFurniture(["Page", "2", "of", "5", "damaged"], FURNITURE)).toEqual(["damaged"]);
    expect(stripFurniture(["Page", "damaged", "of", "the", "12", "walls"], FURNITURE)).toEqual([
      "Page",
      "damaged",
      "of",
      "the",
      "12",
      "walls",
    ]);
  });

  it("each furniture pattern must match the whole token, not a prefix of it", () => {
    expect(stripFurniture(["Pageant", "2", "offer", "5th"], FURNITURE)).toEqual(["Pageant", "2", "offer", "5th"]);
  });

  it("a base word deleted from the kit render is caught even if it looks like furniture", () => {
    const diff = compareTokenMultisets(["Page", "damaged"], ["damaged"]);
    expect(diff.missing).toEqual({ Page: 1 });
  });

  it("refuses a one-pattern furniture run, which could remove a body word", () => {
    expect(() => stripFurniture(["Page"], [[/Page/]])).toThrow(/at least two/);
  });

  it("new labels are removed from the kit render only, once per declaration", () => {
    expect(stripNewLabels(["PRELIMINARY", "report"], LABELS)).toEqual(["report"]);
    expect(stripNewLabels(["PRELIMINARY", "PRELIMINARY", "report"], LABELS)).toEqual(["PRELIMINARY", "report"]);
    // The base keeps its own PRELIMINARY, so a kit render that lost the word is caught.
    const diff = compareTokenMultisets(["PRELIMINARY", "report"], stripNewLabels(["PRELIMINARY", "report"], LABELS));
    expect(diff.missing).toEqual({ PRELIMINARY: 1 });
  });
});

describe("RA-9029 text order helper (AC-7)", () => {
  const written = () => jobLines();

  it("a kit render that follows the written section order passes", async () => {
    expect(sequenceMismatch(await kitTokens(), written())).toBeNull();
  });

  it("catches one word swapped mid-paragraph, which the multiset check alone cannot", async () => {
    const swapped = jobLines().map((l) =>
      l === SYNTHETIC_JOB.sections[2].body ? "Two air movers and four dehumidifiers were placed on day one." : l,
    );
    const drawn = await kitTokens(swapped);
    expect(compareTokenMultisets(await baseTokens(), drawn).equal).toBe(true);
    expect(sequenceMismatch(drawn, written())).toMatchObject({ expected: "dehumidifiers", drawn: "air" });
  });

  it("catches trailing extra and missing tokens", () => {
    expect(sequenceMismatch(["a", "b", "c"], ["a b"])).toEqual({ index: 2, expected: undefined, drawn: "c" });
    expect(sequenceMismatch(["a"], ["a b"])).toEqual({ index: 1, expected: "b", drawn: undefined });
    expect(sequenceMismatch([], ["a"])).toEqual({ index: 0, expected: "a", drawn: undefined });
  });

  it("refuses an empty written order instead of reporting a match", () => {
    expect(() => sequenceMismatch([], [])).toThrow(/empty/);
    expect(() => sequenceMismatch(["a"], ["   "])).toThrow(/empty/);
  });
});
