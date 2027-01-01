// @vitest-environment jsdom
/**
 * RA-7568 — offline save from the quick moisture pad must land in the
 * RA-1124 NIR sync queue and drain exactly once on reconnect.
 *
 * This file drives the live component against the real queueWrite /
 * drainQueue helpers (with the shared in-memory IndexedDB fake). Mocking
 * the queue away would let a "queues when offline" assertion pass while
 * still losing the reading — the walkthrough failure mode.
 */
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { installFakeIndexedDB } from "@/lib/__tests__/helpers/fake-indexeddb";
import {
  beginOfflineIdentity,
  SYNTHETIC_OFFLINE_OWNER,
} from "@/lib/__tests__/helpers/offline-identity";

const INSPECTION_ID = "insp-t12";
const MOISTURE_ENDPOINT = `/api/inspections/${INSPECTION_ID}/moisture`;

let uninstallIdb: () => void;
let endOfflineIdentity: () => void;
const operationFetch = vi.fn();
let QuickMoistureEntry: typeof import("../QuickMoistureEntry").QuickMoistureEntry;
let drainQueue: typeof import("@/lib/nir-sync-queue").drainQueue;
let getPendingEntries: typeof import("@/lib/nir-sync-queue").getPendingEntries;

beforeEach(async () => {
  uninstallIdb = installFakeIndexedDB();
  vi.resetModules();
  operationFetch.mockReset();
  Object.defineProperty(window.navigator, "onLine", {
    value: true,
    configurable: true,
  });

  ({ QuickMoistureEntry } = await import("../QuickMoistureEntry"));
  ({ drainQueue, getPendingEntries } = await import("@/lib/nir-sync-queue"));
  endOfflineIdentity = await beginOfflineIdentity(operationFetch);
});

afterEach(() => {
  endOfflineIdentity();
  uninstallIdb();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setOnline(value: boolean) {
  Object.defineProperty(window.navigator, "onLine", {
    value,
    configurable: true,
  });
}

function enterWalkthroughReading() {
  fireEvent.click(screen.getByRole("button", { name: "Floor - lounge" }));
  fireEvent.click(screen.getByRole("button", { name: "3" }));
  fireEvent.click(screen.getByRole("button", { name: "7" }));
  fireEvent.click(screen.getByRole("button", { name: "." }));
  fireEvent.click(screen.getByRole("button", { name: "4" }));
  fireEvent.click(screen.getByRole("button", { name: "Save Reading" }));
}

describe("QuickMoistureEntry — offline queue (RA-7568)", () => {
  it("fails closed after account identity is cleared, without claiming a local save", async () => {
    const { clearOfflineContext } = await import("@/lib/offline/account-boundary");
    clearOfflineContext(false);
    setOnline(false);
    const openDatabase = vi.spyOn(indexedDB, "open");
    const onSaved = vi.fn();
    render(<QuickMoistureEntry inspectionId={INSPECTION_ID} onSaved={onSaved} />);

    enterWalkthroughReading();

    await waitFor(() =>
      expect(screen.getByText(/Save failed\. Check the value/i)).toBeInTheDocument(),
    );
    expect(screen.queryByText(/Saved on this device — will sync/i)).not.toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
    expect(openDatabase).not.toHaveBeenCalled();
    expect(operationFetch).not.toHaveBeenCalled();
  });

  it("queues an offline save, shows the local-sync copy, and drains exactly one reading on reconnect", async () => {
    setOnline(false);
    operationFetch.mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({ moistureReading: { id: "mr-1" } }),
    });

    const onSaved = vi.fn();
    render(
      <QuickMoistureEntry inspectionId={INSPECTION_ID} onSaved={onSaved} />,
    );

    enterWalkthroughReading();

    await waitFor(() =>
      expect(
        screen.getByText(/Saved on this device — will sync/i),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByText(/Save failed\. Check the value/i)).not.toBeInTheDocument();
    expect(operationFetch).not.toHaveBeenCalled();
    expect(onSaved).toHaveBeenCalledWith({
      location: "Floor - lounge",
      moistureLevel: 37.4,
      material: "plasterboard",
    });

    const pending = await getPendingEntries(INSPECTION_ID);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      type: "moisture-reading",
      endpoint: MOISTURE_ENDPOINT,
      method: "POST",
      status: "pending",
      owner: SYNTHETIC_OFFLINE_OWNER,
    });
    expect(pending[0].payload).toMatchObject({
      location: "Floor - lounge",
      surfaceType: "plasterboard",
      moistureLevel: 37.4,
    });

    setOnline(true);
    const synced = await drainQueue();
    expect(synced).toBe(1);
    expect(operationFetch).toHaveBeenCalledTimes(1);

    const [url, init] = operationFetch.mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(url).toBe(MOISTURE_ENDPOINT);
    expect(init.method).toBe("POST");
    const headers = new Headers(init.headers);
    expect(headers.get("Idempotency-Key")).toBe(pending[0].id);
    expect(headers.get("X-RestoreAssist-Mutation-Id")).toBe(pending[0].id);
    expect(
      JSON.parse(decodeURIComponent(headers.get("x-restoreassist-offline-owner")!)),
    ).toEqual(SYNTHETIC_OFFLINE_OWNER);
    expect(JSON.parse(String(init.body))).toMatchObject({
      location: "Floor - lounge",
      surfaceType: "plasterboard",
      moistureLevel: 37.4,
      depth: "Surface",
      meterType: "pin",
    });

    const afterDrain = await drainQueue();
    expect(afterDrain).toBe(0);
    expect(operationFetch).toHaveBeenCalledTimes(1);
    await expect(getPendingEntries(INSPECTION_ID)).resolves.toHaveLength(0);
  });

  it("retries a moisture 409 instead of dropping the queued reading, then syncs once", async () => {
    setOnline(false);
    const onSaved = vi.fn();
    render(
      <QuickMoistureEntry inspectionId={INSPECTION_ID} onSaved={onSaved} />,
    );
    enterWalkthroughReading();
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));

    const pending = await getPendingEntries(INSPECTION_ID);
    expect(pending).toHaveLength(1);
    const mutationId = pending[0].id;

    setOnline(true);
    const fetchMock = operationFetch;
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        json: async () => ({
          error:
            "A request with this Idempotency-Key is already in progress. Retry shortly.",
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => ({ moistureReading: { id: "mr-1" } }),
      });

    expect(await drainQueue()).toBe(0);
    await expect(getPendingEntries(INSPECTION_ID)).resolves.toHaveLength(1);

    expect(await drainQueue()).toBe(1);
    await expect(getPendingEntries(INSPECTION_ID)).resolves.toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const keys = fetchMock.mock.calls.map((call) => {
      const headers = new Headers((call[1] as RequestInit).headers);
      return headers.get("Idempotency-Key");
    });
    expect(keys).toEqual([mutationId, mutationId]);
  });

  it("queues on a network error even when navigator.onLine reports true", async () => {
    // The request hangs for four minutes before it fails (RA-9362).
    const pressed = Date.now();
    const clock = vi.spyOn(Date, "now");
    operationFetch.mockImplementation(async () => {
      clock.mockReturnValue(pressed + 4 * 60_000);
      throw new TypeError("Failed to fetch");
    });

    render(<QuickMoistureEntry inspectionId={INSPECTION_ID} />);
    enterWalkthroughReading();

    await waitFor(() =>
      expect(
        screen.getByText(/Saved on this device — will sync/i),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByText(/Save failed\. Check the value/i)).not.toBeInTheDocument();

    const pending = await getPendingEntries(INSPECTION_ID);
    expect(pending).toHaveLength(1);
    expect(pending[0].type).toBe("moisture-reading");
    expect(Date.parse(pending[0].takenAt!) - pressed).toBeLessThan(60_000);
    expect(pending[0].clockOffsetMs).toBeDefined();
    // The first try already said when Save was pressed.
    const sent = new Headers(operationFetch.mock.calls.at(-1)![1]?.headers).get("x-restoreassist-taken-at");
    expect(Math.abs(Number(sent) - pressed)).toBeLessThan(60_000);
  });

  it("posts directly when online and the route succeeds (regression guard)", async () => {
    operationFetch.mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({ moistureReading: { id: "mr-online" } }),
    });

    render(<QuickMoistureEntry inspectionId={INSPECTION_ID} />);
    enterWalkthroughReading();

    await waitFor(() => expect(operationFetch).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Saved" })).toBeInTheDocument(),
    );
    expect(screen.queryByText(/Save failed\. Check the value/i)).not.toBeInTheDocument();
    await expect(getPendingEntries(INSPECTION_ID)).resolves.toHaveLength(0);
  });

  it("saves the meter scale that was picked, and none when none was (RA-8804)", async () => {
    operationFetch.mockImplementation(async () => new Response("{}", { status: 201 }));
    render(<QuickMoistureEntry inspectionId={INSPECTION_ID} />);
    const sent = () => operationFetch.mock.calls.filter(([url]) => String(url).endsWith("/moisture"));
    enterWalkthroughReading();
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(JSON.parse(String(sent()[0][1].body))).not.toHaveProperty("unit");
    await screen.findByRole("button", { name: "Saved" });
    fireEvent.click(screen.getByRole("button", { name: "% MC scale" }));
    fireEvent.click(screen.getByRole("button", { name: "1" }));
    expect(screen.getByText("dry")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "WME scale" }));
    // The guide is a moisture content, so it can't judge a WME reading at all.
    expect(screen.queryByText(/^Guide for/)).toBeNull();
    expect(screen.queryByText(/^(dry|drying|wet)$/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save Reading" }));
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(JSON.parse(String(sent()[1][1].body))).toMatchObject({ unit: "WME", moistureLevel: 1 });
  });

  it("a monitoring point can't also be its own reference (RA-8804)", async () => {
    operationFetch.mockImplementation(async () => new Response("{}", { status: 201 }));
    render(<QuickMoistureEntry inspectionId={INSPECTION_ID} />);
    fireEvent.click(screen.getByRole("button", { name: "Baseline ref" }));
    fireEvent.click(screen.getByRole("button", { name: "Monitoring point" }));
    enterWalkthroughReading();
    const sent = () => operationFetch.mock.calls.filter(([url]) => String(url).endsWith("/moisture"));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(JSON.parse(String(sent()[0][1].body))).toMatchObject({ isBaseline: false, isMonitoringPoint: true });
  });

  it("queues when the moisture route returns a 5xx", async () => {
    operationFetch.mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ error: "Internal server error" }),
    });

    render(<QuickMoistureEntry inspectionId={INSPECTION_ID} />);
    enterWalkthroughReading();

    await waitFor(() =>
      expect(
        screen.getByText(/Saved on this device — will sync/i),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByText(/Save failed\. Check the value/i)).not.toBeInTheDocument();
    await expect(getPendingEntries(INSPECTION_ID)).resolves.toHaveLength(1);
  });

  it("does not queue a 4xx — the technician must retry or fix the input", async () => {
    operationFetch.mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ error: "Location is required" }),
    });

    render(<QuickMoistureEntry inspectionId={INSPECTION_ID} />);
    enterWalkthroughReading();

    await waitFor(() =>
      expect(screen.getByText(/Save failed\. Check the value/i)).toBeInTheDocument(),
    );
    expect(
      screen.queryByText(/Saved on this device — will sync/i),
    ).not.toBeInTheDocument();
    await expect(getPendingEntries(INSPECTION_ID)).resolves.toHaveLength(0);
  });

  it("says the session expired on a 401 and leaves the reading on screen", async () => {
    operationFetch.mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ error: "Unauthorised" }),
    });

    render(<QuickMoistureEntry inspectionId={INSPECTION_ID} />);
    enterWalkthroughReading();

    await waitFor(() =>
      expect(screen.getByText(/Your session has expired/i)).toBeInTheDocument(),
    );
    expect(screen.getByRole("button", { name: /Save Reading/i })).toBeEnabled();
    await expect(getPendingEntries(INSPECTION_ID)).resolves.toHaveLength(0);
  });
});
