import { describe, expect, it } from "vitest";
import { PDFDocument, StandardFonts } from "pdf-lib";
import {
  compareTokenMultisets,
  pdfTokens,
  sequenceMismatch,
  stripFurniture,
  type FurnitureRules,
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
    if (opts.label) {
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

const RULES: FurnitureRules = {
  furniture: [/Page/, /of/, /\d+/],
  allowedNewLabels: ["PRELIMINARY"],
};

const expectedSections = () => jobLines();

describe("RA-9029 text-unchanged helper (AC-1)", () => {
  it("an old and a kit render with the same words compare equal, ignoring furniture and new labels", async () => {
    const before = await drawPdf(jobLines(), { pages: 1 });
    const after = await drawPdf(jobLines(), { pages: 2, label: "PRELIMINARY" });
    const diff = compareTokenMultisets(
      stripFurniture(await pdfTokens(before), RULES),
      stripFurniture(await pdfTokens(after), RULES),
    );
    expect(diff).toEqual({ equal: true, missing: {}, extra: {} });
  });

  it("catches one planted digit in a total", async () => {
    const planted = jobLines().map((l) => l.replace("$1,364.00", "$1,364.01"));
    const diff = compareTokenMultisets(
      stripFurniture(await pdfTokens(await drawPdf(jobLines())), RULES),
      stripFurniture(await pdfTokens(await drawPdf(planted)), RULES),
    );
    expect(diff.equal).toBe(false);
    expect(diff.missing).toEqual({ "$1,364.00": 1 });
    expect(diff.extra).toEqual({ "$1,364.01": 1 });
  });

  it("catches a dropped word and a repeated word", () => {
    const base = ["Two", "dehumidifiers", "were", "placed"];
    expect(compareTokenMultisets(base, ["Two", "dehumidifiers", "placed"]).missing).toEqual({ were: 1 });
    expect(compareTokenMultisets(base, [...base, "placed"]).extra).toEqual({ placed: 1 });
  });

  it("furniture patterns match whole tokens only, so a word containing one is kept", () => {
    const kept = stripFurniture(["Page", "Pageant", "of", "offer", "12", "12m"], RULES);
    expect(kept).toEqual(["Pageant", "offer", "12m"]);
  });
});

describe("RA-9029 text order helper (AC-7)", () => {
  it("a render that follows the written section order passes", async () => {
    const drawn = stripFurniture(await pdfTokens(await drawPdf(jobLines(), { label: "PRELIMINARY" })), {
      furniture: [/Page/, /of/, /\d+/],
      allowedNewLabels: ["PRELIMINARY"],
    });
    const expected = stripFurniture(expectedSections().join(" ").split(/\s+/), RULES);
    expect(sequenceMismatch(drawn, [expected.join(" ")])).toBeNull();
  });

  it("catches one word swapped mid-paragraph, which the multiset check alone cannot", async () => {
    const swapped = jobLines().map((l) =>
      l === SYNTHETIC_JOB.sections[2].body ? "Two air movers and four dehumidifiers were placed on day one." : l,
    );
    const original = jobLines().map((l) =>
      l === SYNTHETIC_JOB.sections[2].body ? "Two dehumidifiers and four air movers were placed on day one." : l,
    );
    const drawnSwapped = stripFurniture(await pdfTokens(await drawPdf(swapped)), RULES);
    const drawnOriginal = stripFurniture(await pdfTokens(await drawPdf(original)), RULES);
    expect(compareTokenMultisets(drawnOriginal, drawnSwapped).equal).toBe(true);
    const mismatch = sequenceMismatch(drawnSwapped, [drawnOriginal.join(" ")]);
    expect(mismatch).not.toBeNull();
    expect(mismatch).toMatchObject({ expected: "dehumidifiers", drawn: "air" });
  });

  it("catches trailing extra and missing tokens", () => {
    expect(sequenceMismatch(["a", "b", "c"], ["a b"])).toEqual({ index: 2, expected: undefined, drawn: "c" });
    expect(sequenceMismatch(["a"], ["a b"])).toEqual({ index: 1, expected: "b", drawn: undefined });
  });
});
