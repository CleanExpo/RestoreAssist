// @vitest-environment jsdom
/**
 * RA-7605 — offline save from EnvironmentalConfirm must land in the RA-1124
 * NIR sync queue and drain exactly once on reconnect.
 *
 * Same no-silent-drop bar as RA-7568 / #2233, RA-7602 / #2237, and
 * RA-7604 / #2239 (MeterPhotoCapture moisture). This file drives the live
 * component against the real queueWrite / drainQueue helpers (shared
 * in-memory IndexedDB fake). Mocking the queue away would let a
 * "queues when offline" assertion pass while still losing the reading.
 *
 * Does not reopen RA-7604 — moisture cases stay in
 * MeterPhotoCapture.offline.test.tsx.
 */
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { installFakeIndexedDB } from "@/lib/__tests__/helpers/fake-indexeddb";
import {
  beginOfflineIdentity,
  SYNTHETIC_OFFLINE_OWNER,
} from "@/lib/__tests__/helpers/offline-identity";

const INSPECTION_ID = "insp-ra-7605";
const ENVIRONMENTAL_ENDPOINT = `/api/inspections/${INSPECTION_ID}/environmental`;

const FIXTURE_PATH = join(
  process.cwd(),
  "lib/vision/__tests__/fixtures/moisture-meter-18-5.png",
);
const FIXTURE_BYTES = readFileSync(FIXTURE_PATH);

let uninstallIdb: () => void;
let endOfflineIdentity: () => void;
const operationFetch = vi.fn();
let MeterPhotoCapture: typeof import("../MeterPhotoCapture").MeterPhotoCapture;
let drainQueue: typeof import("@/lib/nir-sync-queue").drainQueue;
let getPendingEntries: typeof import("@/lib/nir-sync-queue").getPendingEntries;

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

beforeEach(async () => {
  uninstallIdb = installFakeIndexedDB();
  vi.resetModules();
  operationFetch.mockReset();
  Object.defineProperty(window.navigator, "onLine", {
    value: true,
    configurable: true,
  });

  vi.doMock("react-hot-toast", () => ({
    default: { success: vi.fn(), error: vi.fn() },
  }));
  vi.doMock("@/components/providers/CapacitorProvider", () => ({
    useCapacitor: () => ({ hasNativeCamera: false }),
  }));
  vi.doMock("@/lib/capacitor", () => ({ fireHaptic: vi.fn() }));

  ({ MeterPhotoCapture } = await import("../MeterPhotoCapture"));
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

async function reachConfirmForm(props?: { onReadingAccepted?: () => void }) {
  render(
    <MeterPhotoCapture
      inspectionId={INSPECTION_ID}
      mode="environmental"
      onReadingAccepted={props?.onReadingAccepted}
    />,
  );
  await attachMeterPhoto();
  fireEvent.click(
    screen.getByRole("button", { name: /Analyse meter photo with AI/i }),
  );
  await waitFor(() => {
    expect(
      screen.getByText(/Confirm Environmental Reading/i),
    ).toBeInTheDocument();
  });
}

function confirmAndSave({
  temp = "22.4",
  rh = "55",
  dew = "12.1",
}: { temp?: string; rh?: string; dew?: string } = {}) {
  const inputs = screen.getAllByRole("spinbutton");
  fireEvent.change(inputs[0], { target: { value: temp } });
  fireEvent.change(inputs[1], { target: { value: rh } });
  fireEvent.change(inputs[2], { target: { value: dew } });
  fireEvent.click(screen.getByRole("button", { name: /Apply to Inspection/i }));
}

describe("MeterPhotoCapture EnvironmentalConfirm — offline queue (RA-7605)", () => {
  it("fails closed after account identity is cleared, without claiming a local save", async () => {
    const onReadingAccepted = vi.fn();
    await reachConfirmForm({ onReadingAccepted });
    const { clearOfflineContext } = await import("@/lib/offline/account-boundary");
    clearOfflineContext(false);
    setOnline(false);
    const openDatabase = vi.spyOn(indexedDB, "open");

    confirmAndSave();

    await waitFor(() =>
      expect(
        screen.getByText(/verify your account before saving offline work/i),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByText(/Saved on this device — will sync/i)).not.toBeInTheDocument();
    expect(onReadingAccepted).not.toHaveBeenCalled();
    expect(openDatabase).not.toHaveBeenCalled();
    expect(operationFetch).not.toHaveBeenCalled();
  });

  it("queues an offline save, shows the local-sync copy, and drains exactly one write on reconnect", async () => {
    await reachConfirmForm();
    expect(operationFetch).not.toHaveBeenCalled();

    setOnline(false);
    confirmAndSave();

    await waitFor(() =>
      expect(
        screen.getByText(/Saved on this device — will sync/i),
      ).toBeInTheDocument(),
    );
    expect(operationFetch).not.toHaveBeenCalled();

    const pending = await getPendingEntries(INSPECTION_ID);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      type: "environmental-data",
      endpoint: ENVIRONMENTAL_ENDPOINT,
      method: "POST",
      status: "pending",
      owner: SYNTHETIC_OFFLINE_OWNER,
    });
    expect(pending[0].payload).toMatchObject({
      ambientTemperature: 22.4,
      humidityLevel: 55,
      dewPoint: 12.1,
      notes: "Entered manually from thermo-hygrometer photo",
    });
    expect(String((pending[0].payload as { notes?: string }).notes)).not.toMatch(
      /OCR/i,
    );
    expect(String((pending[0].payload as { notes?: string }).notes)).not.toContain(
      "null",
    );

    operationFetch.mockResolvedValue(
      jsonResponse(201, { environmentalData: { id: "env-1" } }),
    );
    setOnline(true);
    const synced = await drainQueue();
    expect(synced).toBe(1);
    expect(operationFetch).toHaveBeenCalledTimes(1);

    const [url, init] = operationFetch.mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(url).toBe(ENVIRONMENTAL_ENDPOINT);
    expect(init.method).toBe("POST");
    const headers = new Headers(init.headers);
    expect(headers.get("Idempotency-Key")).toBe(pending[0].id);
    expect(headers.get("X-RestoreAssist-Mutation-Id")).toBe(pending[0].id);
    expect(
      JSON.parse(decodeURIComponent(headers.get("x-restoreassist-offline-owner")!)),
    ).toEqual(SYNTHETIC_OFFLINE_OWNER);
    expect(JSON.parse(String(init.body))).toMatchObject({
      ambientTemperature: 22.4,
      humidityLevel: 55,
      dewPoint: 12.1,
      notes: "Entered manually from thermo-hygrometer photo",
    });

    const afterDrain = await drainQueue();
    expect(afterDrain).toBe(0);
    expect(operationFetch).toHaveBeenCalledTimes(1);
    await expect(getPendingEntries(INSPECTION_ID)).resolves.toHaveLength(0);
  });

  it("retries an environmental 409 instead of dropping the queued reading, then syncs once", async () => {
    await reachConfirmForm();
    setOnline(false);
    confirmAndSave();
    await waitFor(() =>
      expect(
        screen.getByText(/Saved on this device — will sync/i),
      ).toBeInTheDocument(),
    );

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
        json: async () => ({ environmentalData: { id: "env-1" } }),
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
    await reachConfirmForm();
    // The request hangs for four minutes before it fails (RA-9362).
    const pressed = Date.now();
    const clock = vi.spyOn(Date, "now");
    operationFetch.mockImplementation(async () => {
      clock.mockReturnValue(pressed + 4 * 60_000);
      throw new TypeError("Failed to fetch");
    });
    confirmAndSave();

    await waitFor(() =>
      expect(
        screen.getByText(/Saved on this device — will sync/i),
      ).toBeInTheDocument(),
    );

    const pending = await getPendingEntries(INSPECTION_ID);
    expect(pending).toHaveLength(1);
    expect(pending[0].type).toBe("environmental-data");
    expect(Date.parse(pending[0].takenAt!) - pressed).toBeLessThan(60_000);
    expect(pending[0].clockOffsetMs).toBeDefined();
    // The first try already said when Save was pressed.
    const sent = new Headers(operationFetch.mock.calls.at(-1)![1]?.headers).get("x-restoreassist-taken-at");
    expect(Math.abs(Number(sent) - pressed)).toBeLessThan(60_000);
  });

  it("posts directly when online and the route succeeds (regression guard)", async () => {
    const onReadingAccepted = vi.fn();
    await reachConfirmForm({ onReadingAccepted });
    operationFetch.mockResolvedValueOnce(
      jsonResponse(201, { environmentalData: { id: "env-online" } }),
    );
    operationFetch.mockResolvedValueOnce(
      jsonResponse(201, { photo: { id: "meter-photo" } }),
    );
    operationFetch.mockResolvedValueOnce(
      jsonResponse(200, { photos: [{ id: "meter-photo", url: "signed-url" }] }),
    );
    confirmAndSave();

    await waitFor(() => {
      expect(
        operationFetch.mock.calls.some(
          (call) => call[0] === ENVIRONMENTAL_ENDPOINT,
        ),
      ).toBe(true);
    });
    const envCall = operationFetch.mock.calls.find(
      (call) => call[0] === ENVIRONMENTAL_ENDPOINT,
    ) as [string, RequestInit];
    const [url, init] = envCall;
    expect(url).toBe(ENVIRONMENTAL_ENDPOINT);
    const headers = new Headers(init.headers);
    expect(headers.get("Idempotency-Key")).toBeTruthy();
    expect(headers.get("X-RestoreAssist-Mutation-Id")).toBe(
      headers.get("Idempotency-Key"),
    );
    expect(
      screen.queryByText(/Saved on this device — will sync/i),
    ).not.toBeInTheDocument();
    await waitFor(() => expect(onReadingAccepted).toHaveBeenCalledTimes(1));
    await expect(getPendingEntries(INSPECTION_ID)).resolves.toHaveLength(0);
  });

  it("queues when the environmental route returns a 5xx", async () => {
    await reachConfirmForm();
    operationFetch.mockResolvedValueOnce(
      jsonResponse(503, { error: "Internal server error" }),
    );
    confirmAndSave();

    await waitFor(() =>
      expect(
        screen.getByText(/Saved on this device — will sync/i),
      ).toBeInTheDocument(),
    );
    await expect(getPendingEntries(INSPECTION_ID)).resolves.toHaveLength(1);
  });

  it("does not ask the parent to refetch after a queued save — banner stays, no load-failure toast", async () => {
    // Mirrors /dashboard/inspections/[id]: onReadingAccepted always
    // fetchInspection()s. That setLoading(true) unmounts this card and,
    // offline, toasts "Failed to load inspection" even though the reading
    // is queued — the Bugbot medium on #2239, now on the environmental path.
    const toastError = vi.fn();
    const onReadingAccepted = vi.fn(() => {
      void fetch(`/api/inspections/${INSPECTION_ID}`)
        .then((res) => {
          if (!res.ok) toastError("Failed to load inspection");
        })
        .catch(() => {
          toastError("Failed to load inspection");
        });
    });

    await reachConfirmForm({ onReadingAccepted });
    setOnline(false);
    confirmAndSave();

    await waitFor(() =>
      expect(
        screen.getByText(/Saved on this device — will sync/i),
      ).toBeInTheDocument(),
    );

    expect(onReadingAccepted).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
    expect(
      operationFetch.mock.calls.some(
        (call) => call[0] === `/api/inspections/${INSPECTION_ID}`,
      ),
    ).toBe(false);
    expect(
      screen.getByText(/Thermo-Hygrometer — Photo OCR/i),
    ).toBeInTheDocument();

    operationFetch.mockResolvedValue(
      jsonResponse(201, { environmentalData: { id: "env-1" } }),
    );
    setOnline(true);
    expect(await drainQueue()).toBe(1);
    const envPosts = operationFetch.mock.calls.filter(
      (call) => call[0] === ENVIRONMENTAL_ENDPOINT,
    );
    expect(envPosts).toHaveLength(1);
    const headers = new Headers((envPosts[0][1] as RequestInit).headers);
    expect(headers.get("Idempotency-Key")).toBeTruthy();
    expect(await drainQueue()).toBe(0);
    await expect(getPendingEntries(INSPECTION_ID)).resolves.toHaveLength(0);
    expect(
      screen.getByText(/Saved on this device — will sync/i),
    ).toBeInTheDocument();
  });

  it("does not queue a 4xx — the technician must retry or fix the input", async () => {
    await reachConfirmForm();
    operationFetch.mockResolvedValueOnce(
      jsonResponse(400, {
        error: {
          code: "NOT_FOUND",
          message: "Inspection not found",
        },
      }),
    );
    confirmAndSave();

    await waitFor(() =>
      expect(screen.getByText(/Inspection not found/i)).toBeInTheDocument(),
    );
    expect(
      screen.queryByText(/Saved on this device — will sync/i),
    ).not.toBeInTheDocument();
    await expect(getPendingEntries(INSPECTION_ID)).resolves.toHaveLength(0);
  });

  it("renders the apiError envelope as a string — an error object must not crash the form", async () => {
    const toast = (await import("react-hot-toast")).default;
    await reachConfirmForm();
    operationFetch.mockResolvedValueOnce(
      jsonResponse(400, {
        error: {
          code: "VALIDATION",
          message: "Humidity must be between 0% and 100%",
          eventId: "evt-ra-7605",
        },
      }),
    );
    confirmAndSave();

    await waitFor(() =>
      expect(
        screen.getByRole("alert"),
      ).toHaveTextContent("Humidity must be between 0% and 100%"),
    );
    expect(toast.error).toHaveBeenCalledWith(
      "Humidity must be between 0% and 100%",
    );
    expect(
      screen.queryByText(/\[object Object\]/i),
    ).not.toBeInTheDocument();
    await expect(getPendingEntries(INSPECTION_ID)).resolves.toHaveLength(0);
  });

  it("does not queue a partial reading that would 400/500 on drain", async () => {
    await reachConfirmForm();
    setOnline(false);
    confirmAndSave({ rh: "" });

    await waitFor(() =>
      expect(
        screen.getByText(/Enter temperature and humidity before saving/i),
      ).toBeInTheDocument(),
    );
    expect(
      screen.queryByText(/Saved on this device — will sync/i),
    ).not.toBeInTheDocument();
    expect(operationFetch).not.toHaveBeenCalled();
    await expect(getPendingEntries(INSPECTION_ID)).resolves.toHaveLength(0);
  });

  it("does not queue an out-of-range temperature that the route would reject", async () => {
    await reachConfirmForm();
    setOnline(false);
    confirmAndSave({ temp: "99" });

    await waitFor(() =>
      expect(
        screen.getByText(/Temperature must be between -20°C and 55°C/i),
      ).toBeInTheDocument(),
    );
    expect(
      screen.queryByText(/Saved on this device — will sync/i),
    ).not.toBeInTheDocument();
    expect(operationFetch).not.toHaveBeenCalled();
    await expect(getPendingEntries(INSPECTION_ID)).resolves.toHaveLength(0);
  });

  it("does not queue an out-of-range humidity that the route would reject", async () => {
    await reachConfirmForm();
    setOnline(false);
    confirmAndSave({ rh: "140" });

    await waitFor(() =>
      expect(
        screen.getByText(/Humidity must be between 0% and 100%/i),
      ).toBeInTheDocument(),
    );
    expect(operationFetch).not.toHaveBeenCalled();
    await expect(getPendingEntries(INSPECTION_ID)).resolves.toHaveLength(0);
  });
});
