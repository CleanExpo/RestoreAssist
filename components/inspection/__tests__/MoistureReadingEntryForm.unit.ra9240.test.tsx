// @vitest-environment jsdom
/**
 * RA-9240: a paired meter can answer with relative humidity. Saved without its
 * unit, that number reads back as moisture and can make a wet material look dry.
 */
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const meter = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("@/hooks/use-bluetooth-meter", async (original) => ({
  ...(await original<typeof import("@/hooks/use-bluetooth-meter")>()),
  useBluetoothMeter: () => ({
    availability: "available",
    paired: { name: "Meter" },
    pairing: false,
    reading: false,
    lastReading: null,
    pair: async () => {},
    read: meter.read,
    disconnect: async () => {},
  }),
}));

const queue = vi.hoisted(() => ({ write: vi.fn() }));
vi.mock("@/lib/nir-sync-queue", () => ({ queueWrite: queue.write }));

import { MoistureReadingEntryForm } from "../MoistureReadingEntryForm";

const HUMIDITY = { relativeHumidityPercent: 12, temperatureCelsius: 21 };
const MOISTURE = { moistureContentPercent: 18.5 };
const fetchMock = vi.fn();
const onSuccess = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(
    new Response(JSON.stringify({ moistureReading: { id: "mr_1" } }), { status: 201 }),
  );
  vi.stubGlobal("fetch", fetchMock);
  onSuccess.mockReset();
  queue.write.mockReset();
  render(<MoistureReadingEntryForm inspectionId="insp_1" onSuccess={onSuccess} />);
  fireEvent.change(screen.getByLabelText(/^Location/i), { target: { value: "Lounge" } });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function readMeter(reading: object, level: string) {
  meter.read.mockResolvedValue(reading);
  fireEvent.click(screen.getByRole("button", { name: "Read from paired meter" }));
  await waitFor(() => expect(screen.getByRole("spinbutton")).toHaveValue(Number(level)));
}

async function saved() {
  fireEvent.click(screen.getByRole("button", { name: /Save Reading/i }));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  return JSON.parse(fetchMock.mock.calls[0][1].body);
}

describe("MoistureReadingEntryForm: a humidity reading says so (RA-9240)", () => {
  it("labels and sends humidity as humidity, and gives it no dry badge", async () => {
    await readMeter(HUMIDITY, "12");
    expect(screen.getByLabelText(/Relative Humidity \(%\)/)).toHaveValue(12);
    expect(screen.queryByText("Dry")).not.toBeInTheDocument();
    expect(await saved()).toMatchObject({ moistureLevel: 12, unit: "RH" });
  });

  it("correcting the number keeps it a humidity reading", async () => {
    await readMeter(HUMIDITY, "12");
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "13" } });
    expect(await saved()).toMatchObject({ moistureLevel: 13, unit: "RH" });
  });

  it("clearing the box goes back to a moisture reading", async () => {
    await readMeter(HUMIDITY, "12");
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText(/Moisture Reading \(%\)/), { target: { value: "20" } });
    expect(await saved()).not.toHaveProperty("unit");
  });

  it.each([
    ["hygrometer", /Relative Humidity \(%\)/, "RH"],
    ["infrared", /Temperature \(°C\)/, "CELSIUS"],
  ])("a value typed from a %s is saved in that meter's unit", async (meterType, label, unit) => {
    fireEvent.change(screen.getByLabelText(/Meter Type/i), { target: { value: meterType } });
    fireEvent.change(screen.getByLabelText(label), { target: { value: "12" } });
    expect(screen.queryByText("Dry")).not.toBeInTheDocument();
    expect(await saved()).toMatchObject({ moistureLevel: 12, unit });
  });

  it("a moisture reading taken after a humidity one is moisture", async () => {
    await readMeter(HUMIDITY, "12");
    await readMeter(MOISTURE, "18.5");
    expect(await saved()).not.toHaveProperty("unit");
  });

  const chooseMeter = (value: string) =>
    fireEvent.change(screen.getByLabelText(/Meter Type/i), { target: { value } });

  it("changing the meter type clears a number the other meter gave", async () => {
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "55" } });
    chooseMeter("hygrometer");
    expect(screen.getByRole("spinbutton")).toHaveValue(null);
    await readMeter(HUMIDITY, "12");
    chooseMeter("pin");
    expect(screen.getByRole("spinbutton")).toHaveValue(null);
    expect(screen.queryByText(/Value from paired meter/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "20" } });
    const body = await saved();
    expect(body).toMatchObject({ moistureLevel: 20, source: "manual" });
    expect(body).not.toHaveProperty("unit");
  });

  it("the copy kept for offline carries the unit and where it came from", async () => {
    fetchMock.mockRejectedValue(new TypeError("offline"));
    await readMeter(HUMIDITY, "12");
    fireEvent.click(screen.getByRole("button", { name: /Save Reading/i }));
    await waitFor(() => expect(queue.write).toHaveBeenCalledTimes(1));
    expect(queue.write.mock.calls[0][0].payload).toMatchObject({
      moistureLevel: 12,
      unit: "RH",
      source: "ble",
    });
    expect(onSuccess).toHaveBeenCalledWith(expect.objectContaining({ moistureLevel: 12, unit: "RH" }));
  });

  it("hands the saved reading back with its unit", async () => {
    await readMeter(HUMIDITY, "12");
    await saved();
    await waitFor(() =>
      expect(onSuccess).toHaveBeenCalledWith(expect.objectContaining({ unit: "RH" })),
    );
  });
});
