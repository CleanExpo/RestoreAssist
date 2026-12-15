/**
 * RA-8772: run the real export functions and hand back the element they put in
 * the page. The caller mocks html2canvas and jspdf with the two mocks here.
 */
import { vi } from "vitest";

let captured: HTMLElement | null = null;

export const html2canvasMock = async (element: HTMLElement) => {
  captured = element.cloneNode(true) as HTMLElement;
  return { width: 100, height: 10, toDataURL: () => "data:," };
};

export class JsPdfMock {
  addPage() {}
  addImage() {}
  save() {}
}

export async function capture(run: () => Promise<void>): Promise<HTMLElement> {
  captured = null;
  const getContext = vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue(null);
  try {
    await run();
  } finally {
    getContext.mockRestore();
  }
  if (!captured) throw new Error("the export drew nothing: html2canvas was not called");
  return captured;
}
