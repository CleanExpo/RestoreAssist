// @vitest-environment jsdom
/** RA-7968 - captures refused on a finished job are listed, never hidden or lost. */
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bootQueues,
  finishedJob,
  json,
  type Reply,
} from "@/lib/__tests__/helpers/finished-job-queues";

vi.mock("react-hot-toast", () => ({
  default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { id: "user-a" } }, status: "authenticated" }),
}));
vi.mock("@/lib/image-compression", () => ({
  compressImageForUpload: vi.fn(async (blob: Blob) => ({
    blob,
    originalSize: blob.size,
    compressedSize: blob.size,
    format: "image/webp",
    skipped: true,
  })),
}));

const HOUR = 60 * 60 * 1000;
const START = Date.parse("2026-12-20T00:00:00.000Z");
let uninstall: (() => void) | undefined;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
});
afterEach(() => {
  cleanup();
  uninstall?.();
  uninstall = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function boot(reply: Reply) {
  const app = await bootQueues(reply);
  uninstall = app.uninstall;
  return app;
}
type App = Awaited<ReturnType<typeof boot>>;

const addReading = (
  app: App,
  id: string,
  type: "moisture-reading" | "environmental-data" = "moisture-reading",
) =>
  app.readings.queueWrite({
    id,
    type,
    endpoint: `/api/inspections/done/${type === "moisture-reading" ? "moisture" : "environmental"}`,
    method: "POST",
    payload:
      type === "moisture-reading"
        ? { location: "Bedroom", surfaceType: "Timber", moistureLevel: 14 }
        : { ambientTemperature: 24, humidityLevel: 55, dewPoint: 14 },
    inspectionId: "done",
  });
it("asks for a reading whose clock changed to be checked, then sends the time shown", async () => {
  const app = await boot(() => json({ moistureReading: { id: "m1" } }, 201));
  await addReading(app, "mutation-clock");
  // The clock was put forward a day before the device got signal.
  vi.setSystemTime(START + 24 * HOUR);
  const answered = app.fetchMock.getMockImplementation()!;
  app.fetchMock.mockImplementation(async (url, init) =>
    url === "/api/auth/offline-context"
      ? json({ owner: app.boundary.getOfflineOwner(), serverTime: START + HOUR })
      : answered(url, init),
  );
  await app.readings.drainQueue();
  const { EvidenceQueueRecovery } = await import("../EvidenceQueueRecovery");
  render(<EvidenceQueueRecovery inspectionId="done" />);
  const shown = new Date(START).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" });
  expect(await screen.findByText(new RegExp(`Saved as taken ${shown.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`))).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Remove this copy" })).toBeInTheDocument();
  expect(app.posts("/done/")).toHaveLength(0);

  fireEvent.click(screen.getByRole("button", { name: "Retry reading" }));
  await waitFor(() => expect(app.posts("/done/")).toHaveLength(1));
  expect(new Headers(app.posts("/done/")[0][1]?.headers).get("x-restoreassist-taken-at")).toBe(String(START));
  await waitFor(() => expect(screen.queryByText(/Saved as taken/)).toBeNull());
});

const addPhoto = (app: App, extra: Record<string, unknown> = {}) =>
  app.photos.queueEvidenceUpload({
    id: "photo-done",
    inspectionId: "done",
    blob: new Blob(["photo"]),
    filename: "room.webp",
    mimeType: "image/webp",
    ...extra,
  });
async function showPanel() {
  const { EvidenceQueueRecovery } = await import("../EvidenceQueueRecovery");
  return render(<EvidenceQueueRecovery inspectionId="done" />);
}

describe("RA-7968 recovery panel", () => {
  it("[recovery-panel] lists a refused reading and photo with the reason, Retry and Save backup", async () => {
    const app = await boot(() => finishedJob());
    await addReading(app, "mutation-done");
    await addPhoto(app);
    await app.readings.drainQueue();
    await app.photos.drainEvidenceQueue();
    await showPanel();
    expect(
      await screen.findByRole("heading", { name: "Saved on this device (2)" }),
    ).toBeInTheDocument();
    expect(screen.getByText(/Moisture reading: Bedroom/)).toBeInTheDocument();
    expect(screen.getByText("room.webp")).toBeInTheDocument();
    expect(screen.getAllByText(/Not uploaded: this job is finished/)).toHaveLength(2);
    expect(screen.queryByText(/may already be on the job/)).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^Retry/ })).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "Save backup" })).toHaveLength(2);
  });

  it("[recovery-panel] says a photo sent earlier may already be on the job", async () => {
    const app = await boot(() => finishedJob());
    await addPhoto(app, { directRetryKey: "photo-done", liveSentAt: new Date().toISOString() });
    await app.photos.drainEvidenceQueue();
    await showPanel();
    expect(await screen.findByText(/may already be on the job/)).toBeInTheDocument();
  });

  it("[recovery-panel] Retry on a reading sends it and clears the row once the job is open", async () => {
    let finished = true;
    const app = await boot(() =>
      finished ? finishedJob() : json({ moistureReading: { id: "r1" } }, 201),
    );
    await addReading(app, "mutation-done");
    await app.readings.drainQueue();
    await showPanel();
    finished = false;
    fireEvent.click(await screen.findByRole("button", { name: "Retry reading" }));
    await waitFor(() => expect(app.posts("/done/")).toHaveLength(2));
    await waitFor(() =>
      expect(screen.queryByText(/Moisture reading/)).not.toBeInTheDocument(),
    );
  });

  it("[recovery-panel] warns before retrying an old environmental reading that failed another way", async () => {
    const app = await boot(() => json({ error: "down" }, 503));
    await addReading(app, "mutation-env", "environmental-data");
    for (let n = 0; n < 6; n++) await app.readings.drainQueue();
    vi.setSystemTime(START + 24 * HOUR);
    await showPanel();
    expect(
      await screen.findByText(/Check the job's readings\. If it is there, remove this copy/),
    ).toBeInTheDocument();
  });

  it("[recovery-panel] Retry on a screen left open past the day asks first, and sends nothing (RA-9362)", async () => {
    const app = await boot(() => json({ error: "down" }, 503));
    await addReading(app, "mutation-env", "environmental-data");
    for (let n = 0; n < 6; n++) await app.readings.drainQueue();
    vi.setSystemTime(START + 22 * HOUR);
    await showPanel();
    const retry = await screen.findByRole("button", { name: "Retry reading" });
    expect(screen.queryByText(/may already be on the job/)).not.toBeInTheDocument();
    const sends = app.posts("/done/").length;
    vi.setSystemTime(START + 25 * HOUR);
    fireEvent.click(retry);
    expect(await screen.findByText(/Check the job's readings\. If it is there, remove this copy/)).toBeInTheDocument();
    expect(app.posts("/done/")).toHaveLength(sends);
    fireEvent.click(screen.getByRole("button", { name: "Retry reading" }));
    await waitFor(() => expect(app.posts("/done/")).toHaveLength(sends + 1));
  });

  it("[recovery-panel] offers to remove a reading only when it may already be on the job, and asks first", async () => {
    const app = await boot((url) =>
      url.includes("environmental") ? finishedJob() : json({ error: "down" }, 503),
    );
    await addReading(app, "mutation-env", "environmental-data");
    await app.readings.drainQueue();
    await addReading(app, "mutation-lost");
    for (let n = 0; n < 6; n++) await app.readings.drainQueue();
    const { SYNC_QUEUE_CHANGED_EVENT } = await import("@/lib/offline/sync-status-event");
    const name = "It is on the job, remove this copy";
    await showPanel();
    expect(await screen.findByText(/Moisture reading: Bedroom/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();

    // A day later the look-up finds one that looks the same.
    vi.setSystemTime(START + 25 * HOUR);
    app.fetchMock.mockImplementation(async (url: string) =>
      url === "/api/auth/offline-context"
        ? json({ owner: app.boundary.getOfflineOwner() })
        : json({
            moistureReadings: [
              {
                readingDate: new Date(START + 1000).toISOString(),
                location: "Bedroom",
                material: "Timber",
                moistureContent: 14,
              },
            ],
          }),
    );
    await app.readings.retryFailedEntry("mutation-lost");
    await waitFor(() => expect(app.lookups("done")).toHaveLength(1));
    window.dispatchEvent(new Event(SYNC_QUEUE_CHANGED_EVENT));
    const remove = await screen.findByRole("button", { name });

    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    fireEvent.click(remove);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(await app.readings.getFailedEntries("done")).toHaveLength(2);
    confirm.mockReturnValue(true);
    fireEvent.click(remove);
    await waitFor(() =>
      expect(screen.queryByText(/Moisture reading: Bedroom/)).not.toBeInTheDocument(),
    );
    expect(await app.readings.getFailedEntries("done")).toMatchObject([{ id: "mutation-env" }]);
    confirm.mockRestore();
  });

  it("[recovery-panel] shows nothing from the last account, even when its read finishes late", async () => {
    const app = await boot(() => finishedJob());
    await addReading(app, "mutation-done");
    await app.readings.drainQueue();
    const read = app.readings.getFailedEntries;
    let release: () => void = () => {};
    const slow = vi
      .spyOn(app.readings, "getFailedEntries")
      .mockImplementationOnce(async (job) => {
        const rows = await read(job);
        await new Promise<void>((done) => {
          release = done;
        });
        return rows;
      });
    await showPanel();
    await waitFor(() => expect(slow).toHaveBeenCalledTimes(1));
    app.boundary.setOfflineSession("user-b");
    release();
    expect(await screen.findByRole("alert")).toHaveTextContent(/Verify your account/);
    expect(screen.queryByText(/Moisture reading/)).not.toBeInTheDocument();
  });

  it("[recovery-panel] Save backup refuses once the account has changed", async () => {
    const app = await boot(() => finishedJob());
    await addReading(app, "mutation-done");
    await app.readings.drainQueue();
    const { ownsOfflineEntry } = app.boundary;
    let owned = true;
    vi.spyOn(app.boundary, "ownsOfflineEntry").mockImplementation(
      (entry) => owned && ownsOfflineEntry(entry),
    );
    const createObjectURL = vi.fn(() => "blob:test");
    Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() });
    await showPanel();
    const save = await screen.findByRole("button", { name: "Save backup" });
    owned = false;
    fireEvent.click(save);
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(await screen.findByRole("alert")).toHaveTextContent(/Verify your account/);
  });
});

describe("RA-7968 sync badge", () => {
  it("[sync-badge] one refused photo reads as needing attention, not as pending", async () => {
    const app = await boot(() => finishedJob());
    await addPhoto(app);
    await app.photos.drainEvidenceQueue();
    const { NirOfflineProvider, NirSyncStatusBadge } = await import(
      "@/components/nir-offline-provider"
    );
    render(
      <NirOfflineProvider>
        <NirSyncStatusBadge />
      </NirOfflineProvider>,
    );
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveAttribute(
        "aria-label",
        "Sync status: Sync needs attention",
      ),
    );
    // The short label for small screens, then the full one. No pending count.
    expect(screen.getByRole("status")).toHaveTextContent(/^Sync issueSync needs attention$/);
  });
});
