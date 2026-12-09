import { PDFDocument, rgb, StandardFonts } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { opId, pdfDrawOps, readOps } from "../testing/draw-ops";

describe("RA-9032 drawing-command extractor", () => {
  it("[K20] reads a rectangle and a text run at known places and colours, and refuses a path with no box", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([200, 200]);
    const font = await doc.embedFont(StandardFonts.Courier);
    page.drawRectangle({ x: 10, y: 20, width: 30, height: 5, color: rgb(1, 0, 0) });
    page.drawText("Hi", { x: 60, y: 50, size: 9, font, color: rgb(0, 0, 1) });
    const ops = await pdfDrawOps(await doc.save());

    const path = ops.find((o) => o.kind === "path");
    expect(path).toBeDefined();
    if (path?.kind !== "path") throw new Error("no path");
    expect(path.fill).toBe("#ff0000");
    expect(path.paint).toBe("fill");
    const want = [10, 20, 40, 25];
    path.box.forEach((v, i) => expect(Math.abs(v - want[i])).toBeLessThanOrEqual(0.5));

    const text = ops.find((o) => o.kind === "text");
    if (text?.kind !== "text") throw new Error("no text");
    expect(text).toMatchObject({ text: "Hi", fill: "#0000ff", size: 9 });
    expect(Math.abs(text.x - 60)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(text.y - 50)).toBeLessThanOrEqual(0.5);

    expect(() => readOps([opId("constructPath")], [[opId("fill"), []]])).toThrow(/no bounding box/);
    expect(() => readOps([opId("constructPath")], [[opId("fill"), [], { 0: 1, 1: 2 }]])).toThrow(/no bounding box/);
  });
});
