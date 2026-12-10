import { PDFDocument, type PDFPage } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { resolveBrandColours } from "../contrast";
import {
  COLUMN,
  embedKitFonts,
  layoutText,
  NARROWEST_TEXT_COLUMN,
  pdfSafeCounted,
  type Drawn,
  type KitFonts,
} from "../primitives/base";
import {
  drawAuthorityBlock,
  drawFactGrid,
  drawFooter,
  drawPlate,
  drawProse,
  drawRail,
  measureAuthorityBlock,
  measureFactGrid,
  measurePlate,
  measureProse,
  measureRail,
} from "../primitives/blocks";
import { drawJobThread, drawStateCell, drawStatusLabel, threadBarX } from "../primitives/marks";
import { pdfDrawOps, opHex, type PathOp, type TextOp } from "../testing/draw-ops";
import { SYNTHETIC_JOB, SYNTHETIC_REPORT_ORDER } from "../testing/synthetic-job";
import { pdfTokens, splitTokens } from "../testing/text-tokens";
import { findTokensWiderThan } from "../testing/token-width";
import { KIT_DEFAULT_BRAND_HEX, PALETTE, TYPE_SCALE } from "../tokens";

const ONE_PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const INK = opHex(PALETTE.ink);
const RULE = opHex(PALETTE.rule);

async function blank(): Promise<{ doc: PDFDocument; page: PDFPage; fonts: KitFonts }> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595.28, 841.89]);
  return { doc, page, fonts: await embedKitFonts(doc) };
}

async function opsOf(doc: PDFDocument) {
  const ops = await pdfDrawOps(await doc.save());
  return {
    paths: ops.filter((o): o is PathOp => o.kind === "path"),
    texts: ops.filter((o): o is TextOp => o.kind === "text"),
  };
}

const fills = (paths: PathOp[]) => paths.filter((p) => /fill/i.test(p.paint));
const strokes = (paths: PathOp[]) => paths.filter((p) => /stroke/i.test(p.paint));
const near = (a: number, b: number, tol = 0.5) => Math.abs(a - b) <= tol;

describe("RA-9032 kit colour rule", () => {
  it("[K01] null, empty and unparseable give the kit default; any valid hex is kept, text falls back to ink below AA", () => {
    const cobalt = resolveBrandColours(KIT_DEFAULT_BRAND_HEX).mark;
    for (const unset of [null, undefined, "", "  "]) {
      expect(resolveBrandColours(unset)).toMatchObject({ mark: cobalt, text: cobalt, degraded: null });
    }
    expect(resolveBrandColours("nothex")).toMatchObject({ mark: cobalt, degraded: "unparseable" });
    const navy = resolveBrandColours("#1C2E47");
    expect(navy.mark).toEqual({ r: 0x1c, g: 0x2e, b: 0x47 });
    expect(navy.text).toEqual(navy.mark);
    const lower = resolveBrandColours("#1c2e47");
    expect(lower.mark).toEqual(navy.mark);
    for (const pale of ["#FFD400", "#FFFFFF"]) {
      const c = resolveBrandColours(pale);
      expect(opHex(c.mark)).toBe(pale.toLowerCase());
      expect(c.text).toEqual(PALETTE.ink);
      expect(c.statusLabel).toEqual(PALETTE.ink);
      expect(c.degraded).toBe("low-contrast");
    }
  });
});

describe("RA-9032 kit marks", () => {
  for (const variant of ["cover", "running"] as const) {
    it(`[K02] the ${variant} thread outlines the current step in ink, for white and yellow brands`, async () => {
      for (const hex of ["#FFFFFF", "#FFD400"]) {
        const { doc, page, fonts } = await blank();
        const x = 42;
        const width = 511;
        drawJobThread(page, fonts, { x, top: 700, width, step: 7, brand: resolveBrandColours(hex), variant });
        const { paths } = await opsOf(doc);
        const outlined = strokes(paths).filter((p) => p.stroke === INK);
        expect(outlined, `${variant} ${hex}`).toHaveLength(1);
        expect(near(outlined[0].box[0], threadBarX(x, width, 7), 1)).toBe(true);
        expect(outlined[0].fill).toBe(hex.toLowerCase());
      }
    });
  }

  it("[K03] exactly one bar takes the brand mark colour, at the step's place", async () => {
    for (const step of [1, 4, 10] as const) {
      const { doc, page, fonts } = await blank();
      const brand = resolveBrandColours("#FFD400");
      expect(opHex(brand.mark)).not.toBe(INK);
      expect(opHex(brand.mark)).not.toBe(RULE);
      drawJobThread(page, fonts, { x: 42, top: 700, width: 511, step, brand, variant: "running" });
      const { paths } = await opsOf(doc);
      const branded = fills(paths).filter((p) => p.fill === opHex(brand.mark));
      expect(branded).toHaveLength(1);
      expect(near(branded[0].box[0], threadBarX(42, 511, step), 1)).toBe(true);
      expect(fills(paths)).toHaveLength(10);
    }
  });

  it("[K19] each state mark draws its own shape: full, half or empty", async () => {
    const size = TYPE_SCALE.body;
    const r = size * 0.32;
    const expected = {
      full: { filled: 1, stroked: 0, width: 2 * r },
      half: { filled: 1, stroked: 1, width: r },
      none: { filled: 0, stroked: 1, width: 0 },
    } as const;
    for (const fill of ["full", "half", "none"] as const) {
      const { doc, page, fonts } = await blank();
      drawStateCell(page, fonts, { x: 100, baseline: 500, fill, word: "Wet", maxWidth: 120 });
      const { paths, texts } = await opsOf(doc);
      const f = fills(paths).filter((p) => p.paint !== "fillStroke");
      const s = strokes(paths);
      expect(f, `${fill} fills`).toHaveLength(expected[fill].filled);
      expect(s, `${fill} strokes`).toHaveLength(expected[fill].stroked);
      if (f.length) expect(near(f[0].box[2] - f[0].box[0], expected[fill].width, 0.4), `${fill} width`).toBe(true);
      expect(texts.map((t) => t.text)).toEqual(["Wet"]);
      const mark = [...f, ...s][0];
      expect(mark.box[2]).toBeLessThan(texts[0].x);
    }
  });

  it("[K23] the status label is ink whatever the brand colour", async () => {
    const { doc, page, fonts } = await blank();
    drawStatusLabel(page, fonts, { x: 42, top: 800, status: "PRELIMINARY" });
    const { paths, texts } = await opsOf(doc);
    expect(texts.map((t) => [t.text, t.fill])).toEqual([["PRELIMINARY", INK]]);
    expect(strokes(paths).map((p) => p.stroke)).toEqual([INK]);
    // The label takes no colour input at all; the yellow brand never reaches it.
    expect(resolveBrandColours("#FFD400").statusLabel).toEqual(PALETTE.ink);
  });
});

describe("RA-9032 kit blocks", () => {
  it("[K06] a word wider than the rail column stays inside it: shrunk, then broken and reported", async () => {
    const { doc, page, fonts } = await blank();
    const x = 595.28 - 42 - COLUMN.railWidth;
    const shrinkable = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123"; // 30 characters
    const unbreakable = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCD"; // 40 characters
    const drawn = drawRail(page, fonts, {
      x,
      top: 700,
      brand: resolveBrandColours(null),
      entries: [{ head: shrinkable }, { head: unbreakable, note: "reference" }],
    });
    const { texts } = await opsOf(doc);
    for (const t of texts) {
      const width = fonts.mono.widthOfTextAtSize(t.text, t.size);
      expect(t.x + width, t.text).toBeLessThanOrEqual(x + COLUMN.railWidth + 0.01);
      expect(t.size).toBeGreaterThanOrEqual(5.5 - 0.01);
    }
    expect(texts.map((t) => t.text).join("")).toContain(unbreakable.slice(0, 20));
    expect(texts.map((t) => t.text).join("")).toBe(`${shrinkable}${unbreakable}reference`);
    expect(drawn.degraded).toContainEqual({ part: "text", reason: "broken-token" });
  });

  it("[K07] footer captions never collide", async () => {
    const { doc, page, fonts } = await blank();
    // One line in its lane, but long enough to run under the centre caption.
    const left = "Sample Restoration Co Pty Ltd ABN 00 000 000 000 NSW";
    const centre = "Page 2 of 5";
    const size = TYPE_SCALE.caption;
    const lane = (511 - 18) / 2;
    const leftW = fonts.mono.widthOfTextAtSize(left, size);
    const centreX = 42 + (511 - fonts.mono.widthOfTextAtSize(centre, size)) / 2;
    expect(leftW, "left fits one line").toBeLessThanOrEqual(lane);
    expect(42 + leftW, "left would reach the centre caption").toBeGreaterThan(centreX);
    drawFooter(page, fonts, { x: 42, bottom: 30, width: 511, left, centre, right: "RA-0001" });
    const { texts } = await opsOf(doc);
    const box = (t: TextOp) => [t.x, t.y, t.x + fonts.mono.widthOfTextAtSize(t.text, t.size), t.y + t.size] as const;
    const boxes = texts.map(box);
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const [a, b] = [boxes[i], boxes[j]];
        const overlap = a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
        expect(overlap, `${texts[i].text} / ${texts[j].text}`).toBe(false);
      }
    }
    expect(splitTokens(texts.map((t) => t.text).join(" "))).toEqual(
      expect.arrayContaining([...splitTokens(left), "Page", "2", "of", "5", "RA-0001"]),
    );
  });

  it("[K06] a column too narrow for one character is refused, never drawn past", async () => {
    const { page, fonts } = await blank();
    for (const width of [0, 1, 2, -5, Number.NaN]) {
      expect(() => layoutText("A B C", fonts.mono, 7.5, width), String(width)).toThrow(RangeError);
    }
    // Two columns in 20 pt leave each cell less than its padding: refused, not overflowed.
    expect(() =>
      drawFactGrid(page, fonts, { x: 42, top: 700, width: 20, columns: 2, facts: [{ label: "A", value: "A" }, { label: "B", value: "B" }] }),
    ).toThrow(RangeError);
    expect(layoutText("A", fonts.mono, 7.5, 10).lines).toEqual([{ text: "A", size: 7.5 }]);
  });

  it("[K19] a state cell's word stays inside its width", async () => {
    const { doc, page, fonts } = await blank();
    const x = 420;
    const maxWidth = 120;
    const word = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    const drawn = drawStateCell(page, fonts, { x, baseline: 500, fill: "none", word, maxWidth });
    expect(drawn.width).toBeLessThanOrEqual(maxWidth + 0.01);
    const { texts } = await opsOf(doc);
    expect(texts.map((t) => t.text).join("")).toBe(word);
    for (const t of texts) {
      expect(t.x + fonts.mono.widthOfTextAtSize(t.text, t.size), t.text).toBeLessThanOrEqual(x + maxWidth + 0.01);
    }
  });

  it("[K08] the fact grid refuses a column count that is not a positive integer", async () => {
    const { page, fonts } = await blank();
    for (const columns of [0, -1, 1.5, Number.NaN]) {
      expect(() => drawFactGrid(page, fonts, { x: 42, top: 700, width: 511, columns, facts: [] })).toThrow(RangeError);
      expect(() => measureFactGrid(fonts, { x: 42, top: 700, width: 511, columns, facts: [] })).toThrow(RangeError);
    }
  });

  it("[K09] each measure function returns the height its draw uses", async () => {
    const { doc, page, fonts } = await blank();
    const brand = resolveBrandColours(null);
    const image = await doc.embedPng(ONE_PIXEL_PNG);
    const rail = { x: 400, top: 800, brand, entries: [{ head: "AS-IICRC S500:2025", note: "Section 12" }, { head: "E-01 to E-02" }] };
    const prose = { x: 42, top: 800, width: 300, text: SYNTHETIC_JOB.sections[1].body };
    const plate = { x: 42, top: 700, width: 240, plateId: "E-01", title: "Kitchen sink cabinet", meta: "Captured on site", frameHeight: 120, image };
    const facts = { x: 42, top: 500, width: 511, columns: 3, facts: [{ label: "Job", value: "RA-0001" }, { label: "Property", value: SYNTHETIC_JOB.propertyAddress }] };
    const authority = { x: 42, top: 300, width: 511, signatories: [{ name: "Alex Example · Owner", lines: ["Signed on site"], signature: image }] };
    const pairs: Array<[Drawn, Drawn]> = [
      [measureRail(fonts, rail), drawRail(page, fonts, rail)],
      [measureProse(fonts, prose), drawProse(page, fonts, prose)],
      [measurePlate(fonts, plate), drawPlate(page, fonts, plate)],
      [measureFactGrid(fonts, facts), drawFactGrid(page, fonts, facts)],
      [measureAuthorityBlock(fonts, authority), drawAuthorityBlock(page, fonts, authority)],
    ];
    for (const [measured, drawn] of pairs) expect(measured).toEqual(drawn);
    // Measuring needs no page, so it cannot draw: a document only measured stays empty.
    const empty = await blank();
    measureRail(empty.fonts, rail);
    measurePlate(empty.fonts, plate);
    const { paths, texts } = await opsOf(empty.doc);
    expect(paths.length + texts.length).toBe(0);
  });

  it("[K11] every primitive returns its height and a degradation list", async () => {
    const { page, fonts } = await blank();
    const brand = resolveBrandColours(null);
    const results: Drawn[] = [
      drawStatusLabel(page, fonts, { x: 42, top: 800, status: "FINAL" }),
      drawJobThread(page, fonts, { x: 42, top: 780, width: 511, step: 7, brand, variant: "cover" }),
      drawStateCell(page, fonts, { x: 42, baseline: 700, fill: "half", word: "Drying", maxWidth: 120 }),
      drawProse(page, fonts, { x: 42, top: 680, width: 300, text: "Body" }),
      drawRail(page, fonts, { x: 420, top: 680, brand, entries: [{ head: "S500" }] }),
      drawPlate(page, fonts, { x: 42, top: 600, width: 200, plateId: "E-01", title: "Frame", frameHeight: 40 }),
      drawFactGrid(page, fonts, { x: 42, top: 500, width: 511, columns: 2, facts: [{ label: "Job", value: "RA-0001" }] }),
      drawAuthorityBlock(page, fonts, { x: 42, top: 400, width: 511, signatories: [{ name: "Alex Example", lines: [] }] }),
      drawFooter(page, fonts, { x: 42, bottom: 30, width: 511, left: "Left" }),
    ];
    for (const r of results) {
      expect(Number.isFinite(r.height) && r.height > 0).toBe(true);
      expect(Array.isArray(r.degraded)).toBe(true);
    }
  });

  it("[K12] a plate without a photo reports photo/absent; with one it does not", async () => {
    const { doc, page, fonts } = await blank();
    const base = { x: 42, top: 700, width: 240, plateId: "E-01", title: "Kitchen", frameHeight: 120 };
    expect(drawPlate(page, fonts, { ...base, image: null }).degraded).toContainEqual({ part: "photo", reason: "absent" });
    const image = await doc.embedPng(ONE_PIXEL_PNG);
    expect(drawPlate(page, fonts, { ...base, image }).degraded).not.toContainEqual({ part: "photo", reason: "absent" });
  });

  it("[K13] the authority block reports signature/absent when a signatory has no signature", async () => {
    const { doc, page, fonts } = await blank();
    const image = await doc.embedPng(ONE_PIXEL_PNG);
    const signed = { name: "Alex Example · Owner", lines: ["Signed on site"], signature: image };
    const unsigned = { name: "Jordan Sample · Technician", lines: ["Not yet signed"], signature: null };
    const both = drawAuthorityBlock(page, fonts, { x: 42, top: 400, width: 511, signatories: [signed, unsigned] });
    expect(both.degraded).toContainEqual({ part: "signature", reason: "absent" });
    const allSigned = drawAuthorityBlock(page, fonts, { x: 42, top: 200, width: 511, signatories: [signed, signed] });
    expect(allSigned.degraded).not.toContainEqual({ part: "signature", reason: "absent" });
  });

  it("[K14] characters the fonts cannot draw are counted and reported", async () => {
    expect(pdfSafeCounted("Whangārei")).toEqual({ text: "Whangrei", dropped: 1 });
    expect(pdfSafeCounted("Wellington")).toEqual({ text: "Wellington", dropped: 0 });
    const { page, fonts } = await blank();
    const drawn = drawProse(page, fonts, { x: 42, top: 700, width: 300, text: "Site at Whangārei" });
    expect(drawn.degraded).toContainEqual({ part: "text", reason: "dropped-glyphs" });
    const clean = drawProse(page, fonts, { x: 42, top: 600, width: 300, text: "Site at Wellington" });
    expect(clean.degraded).toEqual([]);
  });
});

describe("RA-9032 kit report order", () => {
  it("[K21] the synthetic report drawn with the primitives reads in the written order, and fits the narrowest column", async () => {
    const { doc, page, fonts } = await blank();
    const job = SYNTHETIC_JOB;
    let top = 800;
    top -= drawFactGrid(page, fonts, {
      x: 42,
      top,
      width: 511,
      columns: 3,
      facts: [
        { label: "Job", value: job.jobNumber },
        { label: "Property", value: job.propertyAddress },
        { label: "Loss date", value: job.lossDate },
        { label: "Client", value: job.clientName },
        { label: "Technician", value: job.technicianName },
        { label: "Business", value: job.businessName },
      ],
    }).height;
    for (const section of job.sections) {
      top -= drawProse(page, fonts, { x: 42, top: top - 12, width: 360, text: section.heading, bold: true }).height + 12;
      top -= drawProse(page, fonts, { x: 42, top, width: 360, text: section.body }).height;
    }
    for (const photo of job.photos) {
      top -= 12;
      top -= drawPlate(page, fonts, { x: 42, top, width: 240, plateId: photo.id, title: photo.title, meta: photo.capturedAt, frameHeight: 60 }).height;
    }
    expect(top).toBeGreaterThan(0);
    const drawn = await pdfTokens(await doc.save());
    expect(drawn).toEqual(SYNTHETIC_REPORT_ORDER.flatMap(splitTokens));
    expect(findTokensWiderThan(job, fonts.mono, TYPE_SCALE.caption, NARROWEST_TEXT_COLUMN)).toEqual([]);
    expect(
      findTokensWiderThan({ head: "accounts@coastal-restoration-services.example" }, fonts.mono, TYPE_SCALE.caption, NARROWEST_TEXT_COLUMN),
    ).toEqual(["$.head"]);
  });
});
