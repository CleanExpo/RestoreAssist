// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SignaturePad from "../SignaturePad";

/**
 * RA-8805: a resize used to wipe the drawn signature and leave the sign button
 * enabled, so a blank image was saved as the signature. A phone fires a resize
 * when its address bar shows or hides, and when it is turned.
 *
 * jsdom has no canvas, so this one keeps the two rules that matter: setting
 * width or height wipes the canvas, and drawImage copies what its source holds.
 */
const inked = new WeakMap<HTMLCanvasElement, boolean>();
const proto = HTMLCanvasElement.prototype;
const originals = {
  width: Object.getOwnPropertyDescriptor(proto, "width")!,
  height: Object.getOwnPropertyDescriptor(proto, "height")!,
  clientWidth: Object.getOwnPropertyDescriptor(
    Element.prototype,
    "clientWidth",
  )!,
};
let wrapperWidth = 340;

function installCanvas() {
  for (const side of ["width", "height"] as const) {
    Object.defineProperty(proto, side, {
      configurable: true,
      get: originals[side].get,
      set(this: HTMLCanvasElement, value: number) {
        originals[side].set!.call(this, value);
        inked.set(this, false);
      },
    });
  }
  Object.defineProperty(Element.prototype, "clientWidth", {
    configurable: true,
    get: () => wrapperWidth,
  });
  proto.getContext = vi.fn(function (this: HTMLCanvasElement) {
    return {
      setTransform: vi.fn(),
      scale: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: () => inked.set(this, true),
      clearRect: () => inked.set(this, false),
      drawImage: (source: HTMLCanvasElement) => {
        if (inked.get(source)) inked.set(this, true);
      },
    };
  }) as never;
  proto.toDataURL = vi.fn(function (this: HTMLCanvasElement) {
    return `data:image/png;base64,${inked.get(this) ? "INK" : "BLANK"}`;
  });
  proto.setPointerCapture = vi.fn();
  proto.releasePointerCapture = vi.fn();
}

function draw(canvas: HTMLElement) {
  fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10, pointerId: 1 });
  fireEvent.pointerMove(canvas, { clientX: 80, clientY: 40, pointerId: 1 });
  fireEvent.pointerUp(canvas, { pointerId: 1 });
}

function resizeTo(width: number) {
  wrapperWidth = width;
  fireEvent(window, new Event("resize"));
}

async function signAndReadImage(): Promise<string> {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ consentToken: "ct" }),
    })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ data: {} }) });
  vi.stubGlobal("fetch", fetchMock);
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", { name: "Attest & sign" }));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  return JSON.parse(fetchMock.mock.calls[1][1].body).signatureDataUrl;
}

describe("SignaturePad keeps the signature when the screen changes size (RA-8805)", () => {
  beforeEach(() => {
    wrapperWidth = 340;
    installCanvas();
    render(
      <SignaturePad
        reportId="rep-resize"
        attestationType="MANAGER_COUNTERSIGN"
        actionLabel="Approve scope"
      />,
    );
  });

  afterEach(() => {
    Object.defineProperty(proto, "width", originals.width);
    Object.defineProperty(proto, "height", originals.height);
    Object.defineProperty(
      Element.prototype,
      "clientWidth",
      originals.clientWidth,
    );
    vi.unstubAllGlobals();
  });

  const canvas = () =>
    screen.getByLabelText(/Signature canvas/) as HTMLCanvasElement;

  it("saves the ink when only the height changed (the address bar)", async () => {
    draw(canvas());
    resizeTo(340);
    expect(await signAndReadImage()).toBe("data:image/png;base64,INK");
  });

  it("saves the ink when the phone is turned and turned back", async () => {
    draw(canvas());
    resizeTo(700);
    expect(canvas().style.width).toBe("600px");
    resizeTo(340);
    expect(canvas().style.width).toBe("338px");
    expect(await signAndReadImage()).toBe("data:image/png;base64,INK");
  });

  it("does not bring back a signature that was cleared", () => {
    draw(canvas());
    fireEvent.click(screen.getByRole("button", { name: "Clear signature" }));
    resizeTo(700);
    expect(inked.get(canvas())).toBe(false);
    fireEvent.click(screen.getByRole("checkbox"));
    expect(screen.getByRole("button", { name: "Attest & sign" })).toBeDisabled();
  });
});
