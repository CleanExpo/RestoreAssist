import { vi } from "vitest";

/**
 * jsdom has no canvas, so tests that draw on SignaturePad use this one.
 *
 * It must offer every canvas method the pad calls, drawImage included: the pad
 * copies existing ink whenever it is sized. On a slow machine its first sizing
 * can run after a test has already drawn a stroke (RA-8255).
 */
export function installFakeSignatureCanvas() {
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
    setTransform: vi.fn(),
    scale: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    clearRect: vi.fn(),
    drawImage: vi.fn(),
  })) as never;
  HTMLCanvasElement.prototype.toDataURL = vi.fn(
    () => "data:image/png;base64,AA",
  );
  HTMLCanvasElement.prototype.setPointerCapture = vi.fn();
  HTMLCanvasElement.prototype.releasePointerCapture = vi.fn();
}
