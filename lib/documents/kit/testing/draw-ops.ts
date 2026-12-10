/**
 * RestoreAssist document kit: drawing-command extractor (RA-9032).
 *
 * Test-only. The text helper reads words and cannot see a missing state circle
 * or a status label drawn in the wrong colour. This reads the page's actual
 * drawing commands through pdfjs: every painted path with its paint operator,
 * fill and stroke colour and its box on the page, and every run of text with
 * its fill colour, size and position. Marks and colours are asserted against
 * this, never against the API calls a primitive meant to make.
 */

import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";

export interface PathOp {
  kind: "path";
  page: number;
  /** pdfjs paint operator: "fill", "stroke", "fillStroke" and so on. */
  paint: string;
  fill: string;
  stroke: string;
  /** [minX, minY, maxX, maxY] in page points, after the current transform. */
  box: [number, number, number, number];
}

export interface TextOp {
  kind: "text";
  page: number;
  text: string;
  fill: string;
  /** Font size as set for the run (pdf-lib draws with an unscaled text matrix). */
  size: number;
  x: number;
  y: number;
}

export type DrawOp = PathOp | TextOp;

type Matrix = [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

function multiply(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}

function apply(m: Matrix, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

const NAMES: Record<number, string> = Object.fromEntries(
  Object.entries(OPS as Record<string, number>).map(([name, id]) => [id, name]),
);

function toHex(value: unknown): string {
  return typeof value === "string" ? value.toLowerCase() : "unknown";
}

/**
 * Turn one page's operator list into draw ops. A path without a bounding box
 * throws: an instrument that cannot measure a position must not report one.
 */
export function readOps(fnArray: number[], argsArray: unknown[][], page = 1): DrawOp[] {
  const ops: DrawOp[] = [];
  let state = { ctm: IDENTITY, fill: "#000000", stroke: "#000000", size: 0 };
  const stack: (typeof state)[] = [];
  let textOrigin: [number, number] = [0, 0];
  fnArray.forEach((fn, i) => {
    const args = argsArray[i] ?? [];
    switch (NAMES[fn]) {
      case "save":
        stack.push({ ...state });
        break;
      case "restore":
        state = stack.pop() ?? state;
        break;
      case "transform":
        state = { ...state, ctm: multiply(state.ctm, args as unknown as Matrix) };
        break;
      case "setFillRGBColor":
        state = { ...state, fill: toHex(args[0]) };
        break;
      case "setStrokeRGBColor":
        state = { ...state, stroke: toHex(args[0]) };
        break;
      case "setFont":
        state = { ...state, size: Number(args[1]) || 0 };
        break;
      case "setTextMatrix": {
        const m = Object.values(args[0] as Record<string, number>);
        textOrigin = apply(state.ctm, m[4], m[5]);
        break;
      }
      case "showText": {
        const glyphs = args[0] as Array<{ unicode?: string } | number>;
        const text = glyphs.map((g) => (typeof g === "object" && g ? (g.unicode ?? "") : "")).join("");
        ops.push({ kind: "text", page, text, fill: state.fill, size: state.size, x: textOrigin[0], y: textOrigin[1] });
        break;
      }
      case "constructPath": {
        const paint = NAMES[args[0] as number] ?? "unknown";
        const mm = args[2] ? Object.values(args[2] as Record<string, number>) : [];
        if (mm.length < 4 || mm.slice(0, 4).some((v) => typeof v !== "number" || !Number.isFinite(v))) {
          throw new Error(`draw-ops: path ${i} on page ${page} has no bounding box`);
        }
        // All four corners: under shear or rotation two opposite corners
        // are not the extremes.
        const corners = [
          apply(state.ctm, mm[0], mm[1]),
          apply(state.ctm, mm[2], mm[1]),
          apply(state.ctm, mm[0], mm[3]),
          apply(state.ctm, mm[2], mm[3]),
        ];
        const xs = corners.map((c) => c[0]);
        const ys = corners.map((c) => c[1]);
        const box: [number, number, number, number] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
        ops.push({ kind: "path", page, paint, fill: state.fill, stroke: state.stroke, box });
        break;
      }
      default:
        break;
    }
  });
  return ops;
}

/** Read every painted path and text run from a PDF, in drawing order. */
export async function pdfDrawOps(bytes: Uint8Array): Promise<DrawOp[]> {
  const task = getDocument({ data: bytes.slice(), useSystemFonts: true });
  const doc = await task.promise;
  try {
    const ops: DrawOp[] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const list = await (await doc.getPage(n)).getOperatorList();
      ops.push(...readOps(list.fnArray, list.argsArray as unknown[][], n));
    }
    return ops;
  } finally {
    await task.destroy();
  }
}

/** The pdfjs operator id for a name, for building operator lists in tests. */
export function opId(name: string): number {
  return (OPS as Record<string, number>)[name];
}

/** Hex as pdfjs reports it, for comparing with a kit colour. */
export function opHex(c: { r: number; g: number; b: number }): string {
  return `#${[c.r, c.g, c.b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}
