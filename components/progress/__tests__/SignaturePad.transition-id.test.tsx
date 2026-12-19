// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import SignaturePad from "../SignaturePad";

function armCanvas() {
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
    setTransform: vi.fn(),
    scale: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    clearRect: vi.fn(),
  })) as never;
  HTMLCanvasElement.prototype.toDataURL = vi.fn(
    () => "data:image/png;base64,AA",
  );
  HTMLCanvasElement.prototype.setPointerCapture = vi.fn();
  HTMLCanvasElement.prototype.releasePointerCapture = vi.fn();
}

function drawInk(canvas: HTMLCanvasElement) {
  fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10, pointerId: 1 });
  fireEvent.pointerMove(canvas, { clientX: 80, clientY: 40, pointerId: 1 });
  fireEvent.pointerUp(canvas, { pointerId: 1 });
}

function okFetch() {
  return vi
    .fn()
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ consentToken: "ct_first" }),
    })
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: {
          id: "att_1",
          attestationType: "TECHNICIAN_SIGN_OFF",
          attestedAt: "2026-12-02T00:00:00.000Z",
          integrityHash: "h",
        },
      }),
    });
}

async function sign() {
  drawInk(screen.getByLabelText(/Signature canvas/i) as HTMLCanvasElement);
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", { name: "Attest & sign" }));
}

describe("SignaturePad tells the consent step which claim step is signed (RA-8805)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    armCanvas();
  });

  it("sends the step id to pre-attest and to attest", async () => {
    const fetchMock = okFetch();
    vi.stubGlobal("fetch", fetchMock);
    const onAttested = vi.fn();

    render(
      <SignaturePad
        reportId="rep-1"
        attestationType="TECHNICIAN_SIGN_OFF"
        transitionId="t_77"
        actionLabel="Attest stabilisation"
        onAttested={onAttested}
      />,
    );
    await sign();
    await waitFor(() => expect(onAttested).toHaveBeenCalledTimes(1));

    expect(String(fetchMock.mock.calls[0][0])).toContain("/pre-attest");
    const preBody = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(preBody.transitionId).toBe("t_77");
    expect(preBody.consentAcknowledged).toBe(true);

    expect(String(fetchMock.mock.calls[1][0])).toContain("/attest");
    const attestBody = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(attestBody.transitionId).toBe("t_77");
  });

  it("sends no step id when the pad is not tied to a step", async () => {
    const fetchMock = okFetch();
    vi.stubGlobal("fetch", fetchMock);
    const onAttested = vi.fn();

    render(
      <SignaturePad
        reportId="rep-2"
        attestationType="MANAGER_COUNTERSIGN"
        actionLabel="Manager countersign"
        onAttested={onAttested}
      />,
    );
    await sign();
    await waitFor(() => expect(onAttested).toHaveBeenCalledTimes(1));

    const preBody = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect("transitionId" in preBody).toBe(false);
  });
});
