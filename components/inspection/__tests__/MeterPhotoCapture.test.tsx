// @vitest-environment jsdom
/**
 * MeterPhotoCapture — the inspection capture UI's meter-photo path.
 *
 * The acceptance this file exists to hold: a photo of a moisture meter taken
 * from the inspection capture UI produces a logged MoistureReading via the
 * existing BYOK vision route.
 *
 * Before the wiring change, "Read Meter Display" posted a multipart body to
 * /api/inspections/[id]/analyze-photo — a route that has never existed in this
 * repo — so the button 404'd and no reading could ever be logged. The first
 * test below fails if that regresses, because it asserts the exact URL and
 * JSON body the vision route accepts.
 */
import "@testing-library/jest-dom/vitest";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MeterPhotoCapture,
  environmentalReadingNotes,
  meterReadingToExtraction,
  visionErrorMessage,
} from "../MeterPhotoCapture";

vi.mock("react-hot-toast", () => ({
  default: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("@/components/providers/CapacitorProvider", () => ({
  useCapacitor: () => ({ hasNativeCamera: false }),
}));

vi.mock("@/lib/capacitor", () => ({ fireHaptic: vi.fn() }));

// The same fixture the route test uses: a real PNG of a meter LCD at 18.5% WME.
const FIXTURE_PATH = join(
  process.cwd(),
  "lib/vision/__tests__/fixtures/moisture-meter-18-5.png",
);
const FIXTURE_BYTES = readFileSync(FIXTURE_PATH);
const FIXTURE_BASE64 = FIXTURE_BYTES.toString("base64");

const fetchMock = vi.fn();
global.fetch = fetchMock as unknown as typeof fetch;

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

const READING = {
  brand: "protimeter",
  readingValue: 18.5,
  readingUnit: "WME",
  displayText: "18.5% WME",
  confidence: "high" as const,
};

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Drop the fixture photo onto the hidden capture input, as the camera would. */
async function attachMeterPhoto() {
  const file = new File([FIXTURE_BYTES], "meter.png", { type: "image/png" });
  const input = document.querySelector(
    'input[type="file"]',
  ) as HTMLInputElement;
  Object.defineProperty(input, "files", { value: [file] });
  fireEvent.change(input);
  await waitFor(() => {
    expect(
      screen.getByRole("button", { name: /Analyse meter photo with AI/i }),
    ).toBeInTheDocument();
  });
}

function clickRead() {
  fireEvent.click(
    screen.getByRole("button", { name: /Analyse meter photo with AI/i }),
  );
}

describe("MeterPhotoCapture — moisture photo to logged reading", () => {
  it("sends the photo to the BYOK vision route and logs a MoistureReading the tech confirms", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { reading: READING })) // vision
      .mockResolvedValueOnce(
        jsonResponse(201, { moistureReading: { id: "mr_1" } }),
      ) // moisture
      .mockResolvedValueOnce(jsonResponse(201, { photo: { id: "photo-1" } })) // photo upload
      .mockResolvedValueOnce(jsonResponse(200, { photos: [{ id: "photo-1", url: "signed-url" }] })); // owner readback

    render(<MeterPhotoCapture inspectionId="insp_1" mode="moisture" />);
    await attachMeterPhoto();
    clickRead();

    // 1. The vision call — correct route, correct JSON contract, real bytes.
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [visionUrl, visionInit] = fetchMock.mock.calls[0];
    expect(visionUrl).toBe("/api/vision/extract-reading");
    expect(visionInit.method).toBe("POST");
    const visionBody = JSON.parse(visionInit.body);
    expect(visionBody.mediaType).toBe("image/png");
    expect(visionBody.image).toBe(FIXTURE_BASE64);
    // Raw base64 only — a data: URL prefix would be rejected by the route's
    // base64 charset guard.
    expect(visionBody.image.startsWith("data:")).toBe(false);

    // 2. The extracted value is presented for confirmation, pre-filled.
    await waitFor(() => {
      expect(screen.getByText(/Confirm Moisture Reading/i)).toBeInTheDocument();
    });
    expect(screen.getByText(/18\.5% WME/)).toBeInTheDocument();
    expect(screen.getByText(/High confidence/i)).toBeInTheDocument();
    const moistureInput = screen.getByDisplayValue("18.5");
    expect(moistureInput).toBeInTheDocument();

    // 3. Tech adds the location and surface, then saves.
    fireEvent.change(
      screen.getByPlaceholderText(/Master bedroom — east wall/i),
      { target: { value: "Living Room — timber flooring, centre" } },
    );
    fireEvent.change(screen.getByPlaceholderText(/concrete, timber/i), {
      target: { value: "timber" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save Reading/i }));

    // 4. The MoistureReading is written through the existing moisture route,
    //    carrying the AI-extracted value and tagged as OCR-sourced.
    await waitFor(() => {
      expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
    const [moistureUrl, moistureInit] = fetchMock.mock.calls[1];
    expect(moistureUrl).toBe("/api/inspections/insp_1/moisture");
    expect(moistureInit.method).toBe("POST");
    const saved = JSON.parse(moistureInit.body);
    expect(saved).toMatchObject({
      location: "Living Room — timber flooring, centre",
      surfaceType: "timber",
      moistureLevel: 18.5,
      source: "ocr",
      // Finishing Engine PHO-02/PHO-04: what the photo showed is kept.
      unit: "WME",
      deviceVendor: "Protimeter",
    });
    expect(saved.notes).toContain("18.5% WME");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(fetchMock.mock.calls[2][1].headers["Idempotency-Key"]).toBeTruthy();
    expect(fetchMock.mock.calls[3][0]).toBe("/api/inspections/insp_1/photos");
  });

  // RA-9240: the unit used to be dropped, so 55% humidity was saved as moisture.
  it("shows a humidity display as humidity and saves it as RH", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(200, {
          reading: { ...READING, readingValue: 55, readingUnit: "RH", displayText: "55% RH" },
        }),
      )
      .mockResolvedValue(jsonResponse(201, { moistureReading: { id: "mr_1" } }));

    render(<MeterPhotoCapture inspectionId="insp_1" mode="moisture" />);
    await attachMeterPhoto();
    clickRead();
    await waitFor(() => expect(screen.getByDisplayValue("55")).toBeInTheDocument());
    expect(screen.getByText(/Relative humidity %/i)).toBeInTheDocument();
    expect(screen.queryByText(/^Moisture %/)).toBeNull();

    fireEvent.change(screen.getByPlaceholderText(/Master bedroom — east wall/i), {
      target: { value: "Lounge" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save Reading/i }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toMatchObject({ moistureLevel: 55, unit: "RH" });
    // The photo's own caption goes to the job file, so it must say humidity too.
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(3));
    const caption = fetchMock.mock.calls[2][1].body.get("caption");
    expect(caption).toContain("Humidity meter OCR — 55% RH");
    expect(caption).not.toMatch(/moisture/i);
  });

  it("a misread unit is left out, so it cannot stop the reading being saved", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { reading: { ...READING, readingUnit: "WME%" } }))
      .mockResolvedValue(jsonResponse(201, { moistureReading: { id: "mr_1" } }));

    render(<MeterPhotoCapture inspectionId="insp_1" mode="moisture" />);
    await attachMeterPhoto();
    clickRead();
    await screen.findByText(/Confirm Moisture Reading/i);
    fireEvent.change(screen.getByPlaceholderText(/Master bedroom — east wall/i), {
      target: { value: "Lounge" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save Reading/i }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).not.toHaveProperty("unit");
  });

  it("keeps the meter photo after a failed attachment without posting the saved reading twice", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { reading: READING }))
      .mockResolvedValueOnce(jsonResponse(201, { moistureReading: { id: "mr_1" } }))
      .mockResolvedValueOnce(jsonResponse(500, { error: "photo store unavailable" }))
      .mockResolvedValueOnce(jsonResponse(201, { photo: { id: "photo-1" } }))
      .mockResolvedValueOnce(jsonResponse(200, { photos: [{ id: "photo-1", url: "signed-url" }] }));

    render(<MeterPhotoCapture inspectionId="insp_1" mode="moisture" />);
    await attachMeterPhoto();
    clickRead();
    await screen.findByText(/Confirm Moisture Reading/i);
    fireEvent.change(screen.getByPlaceholderText(/Master bedroom — east wall/i), { target: { value: "Bedroom 4" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Reading" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/Reading saved; photo not attached/);
    expect(screen.getByRole("button", { name: "Save original meter photo copy" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry meter photo" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(5));
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/moisture"))).toHaveLength(1);
    expect(fetchMock.mock.calls[2][1].headers["Idempotency-Key"]).toBe(fetchMock.mock.calls[3][1].headers["Idempotency-Key"]);
  });

  it("never posts to the analyze-photo route that does not exist", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { reading: READING }));

    render(<MeterPhotoCapture inspectionId="insp_1" mode="moisture" />);
    await attachMeterPhoto();
    clickRead();

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    for (const [url] of fetchMock.mock.calls) {
      expect(String(url)).not.toContain("analyze-photo");
    }
  });

  it("tells the tech to add a workspace key when BYOK is unconfigured", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(402, { error: "KEY_MISSING" }));

    render(<MeterPhotoCapture inspectionId="insp_1" mode="moisture" />);
    await attachMeterPhoto();
    clickRead();

    await waitFor(() => {
      expect(screen.getByText(/No Anthropic API key/i)).toBeInTheDocument();
    });
    // The raw error code must never reach the tech.
    expect(screen.queryByText(/^KEY_MISSING$/)).not.toBeInTheDocument();
    // The existing Integrations deep-link renders off this message.
    expect(
      screen.getByRole("link", { name: /Integrations/i }),
    ).toBeInTheDocument();
  });

  it("does not fire vision OCR for environmental mode — presents the confirm form for manual entry", async () => {
    render(<MeterPhotoCapture inspectionId="insp_1" mode="environmental" />);
    await attachMeterPhoto();
    clickRead();

    await waitFor(() => {
      expect(
        screen.getByText(/Confirm Environmental Reading/i),
      ).toBeInTheDocument();
    });
    // Critically: it must not fire a request at a route that does not exist.
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("Finishing Engine checks on the confirm form", () => {
  it("tells the tech, before saving, what the photo did not show", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        reading: { ...READING, brand: "unknown", readingUnit: "unknown" },
      }),
    );
    render(<MeterPhotoCapture inspectionId="insp_1" mode="moisture" />);
    await attachMeterPhoto();
    clickRead();
    const panel = await screen.findByRole("status", { name: "Before you save" });
    const ids = Array.from(panel.querySelectorAll("li")).map((li) =>
      li.getAttribute("data-question-id"),
    );
    // Make/model and units missing; material not yet entered.
    expect(ids).toEqual(["PHO-02", "PHO-04", "PHO-07"]);

    fireEvent.change(screen.getByPlaceholderText(/concrete, timber/i), {
      target: { value: "timber" },
    });
    await waitFor(() =>
      expect(panel.querySelector('[data-question-id="PHO-07"]')).toBeNull(),
    );
  });

  it("still opens the save screen when the vision reply carries a non-string model", async () => {
    // Review P1 on PR 2897: `reading.model?.trim()` threw on a number or
    // object, the catch showed "Network error" and the confirm form never
    // mounted, so the reading could not be saved at all.
    for (const model of [2100, { name: "Surveymaster" }, ["MMS2"], true]) {
      fetchMock.mockReset();
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, { reading: { ...READING, model } }),
      );
      const { unmount } = render(
        <MeterPhotoCapture inspectionId="insp_1" mode="moisture" />,
      );
      await attachMeterPhoto();
      clickRead();
      await screen.findByText(/Confirm Moisture Reading/i);
      expect(screen.queryByText(/Network error/i)).toBeNull();
      unmount();
    }
  });

  it("shows nothing to fix when the photo carried everything", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { reading: { ...READING, model: "Surveymaster" } }),
    );
    render(<MeterPhotoCapture inspectionId="insp_1" mode="moisture" />);
    await attachMeterPhoto();
    clickRead();
    await screen.findByText(/Confirm Moisture Reading/i);
    fireEvent.change(screen.getByPlaceholderText(/concrete, timber/i), {
      target: { value: "timber" },
    });
    await waitFor(() =>
      expect(screen.queryByRole("status", { name: "Before you save" })).toBeNull(),
    );
  });
});

describe("meterReadingToExtraction", () => {
  it("carries the reading, unit, display text and confidence across", () => {
    expect(meterReadingToExtraction(READING)).toEqual({
      type: "moisture",
      moisturePercent: 18.5,
      value: 18.5,
      unit: "WME",
      materialType: null,
      rawText: "18.5% WME",
      confidence: "high",
      deviceVendor: "Protimeter",
      deviceModel: null,
    });
  });

  it("stores a null device model, never throws, when model is not a string", () => {
    for (const model of [2100, { name: "x" }, ["MMS2"], true, null]) {
      const extraction = meterReadingToExtraction({
        ...READING,
        model,
      } as unknown as Parameters<typeof meterReadingToExtraction>[0]);
      expect(extraction.deviceModel).toBeNull();
    }
    expect(
      meterReadingToExtraction({ ...READING, model: "  Surveymaster " })
        .deviceModel,
    ).toBe("Surveymaster");
  });

  it("keeps an unreadable display null rather than inventing a zero reading", () => {
    // The vision route returns a SUCCESSFUL result carrying a null reading
    // whenever confidence is medium or high — only null-plus-low is mapped to
    // NO_READING_DETECTED — so this path is reachable in normal operation.
    for (const confidence of ["high", "medium", "low"] as const) {
      const extraction = meterReadingToExtraction({
        ...READING,
        readingValue: null,
        confidence,
      });
      // BOTH numeric fields must stay null. A fabricated 0 in either is
      // indistinguishable from a genuine bone-dry reading and could be
      // confirmed and saved as one.
      expect(extraction.moisturePercent).toBeNull();
      expect(extraction.value).toBeNull();
      expect(Object.values(extraction)).not.toContain(0);
    }
  });
});

describe("environmentalReadingNotes", () => {
  it("does not claim OCR or interpolate null on the manual path", () => {
    for (const raw of [null, undefined, "", "   "]) {
      const notes = environmentalReadingNotes(raw);
      expect(notes).toBe("Entered manually from thermo-hygrometer photo");
      expect(notes).not.toMatch(/OCR/i);
      expect(notes).not.toContain("null");
    }
  });

  it("keeps OCR provenance when the meter display was read", () => {
    expect(environmentalReadingNotes("22.4°C 55% RH")).toBe(
      'Captured via meter photo OCR. Meter display read: "22.4°C 55% RH"',
    );
  });
});

describe("visionErrorMessage", () => {
  it("maps every route failure code to actionable copy, never the bare code", () => {
    for (const code of [
      "KEY_MISSING",
      "RATE_LIMITED",
      "MODEL_OVERLOADED",
      "NO_READING_DETECTED",
      "PARSE_FAILED",
    ]) {
      const message = visionErrorMessage(500, code);
      expect(message).not.toBe(code);
      expect(message.length).toBeGreaterThan(20);
    }
  });
});
