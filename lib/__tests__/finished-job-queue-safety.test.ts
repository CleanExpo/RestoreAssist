// @vitest-environment jsdom
/**
 * RA-7968 - no look-up, lost answer or late write may lose offline work, bring
 * back removed work, or leave it with no way out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sanitizeString } from "@/lib/sanitize";
import { bootQueues, finishedJob, json, ownerA, ownerB, type Reply } from "./helpers/finished-job-queues";

vi.mock("react-hot-toast", () => ({
  default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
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

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const START = Date.parse("2026-12-20T00:00:00.000Z");
const lost = () => json({ error: "lost answer" }, 503);

let uninstall: (() => void) | undefined;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
});
afterEach(() => {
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

/** Holds the next POST until `answer` is called. */
function heldPost() {
  let answer: (response: Response) => void = () => {};
  const response = new Promise<Response>((done) => {
    answer = done;
  });
  return { response, answer: (value: Response) => answer(value) };
}

const payload = { location: "Bedroom", surfaceType: "Timber", moistureLevel: 14 };
const addReading = (app: App, id: string, content: Record<string, unknown> = payload) =>
  app.readings.queueWrite({
    id,
    type: "moisture-reading",
    endpoint: "/api/inspections/job/moisture",
    method: "POST",
    payload: content,
    inspectionId: "job",
  });
const listed = (at: number, content: typeof payload = payload) => ({
  readingDate: new Date(at).toISOString(),
  location: content.location,
  material: content.surfaceType,
  moistureContent: content.moistureLevel,
});
const allReadings = async (app: App) => app.readings.getPendingEntries("job");

const addPhoto = (app: App, id: string, extra: Record<string, unknown> = {}) =>
  app.photos.queueEvidenceUpload({
    id,
    inspectionId: "job",
    blob: new Blob([`photo ${id}`]),
    filename: `${id}.webp`,
    mimeType: "image/webp",
    ...extra,
  });
const allPhotos = async (app: App) => app.photos.getQueuedEvidenceForInspection("job");

/** Another tab removing a row, straight in the store. */
const removeRow = (database: string, store: string, id: string) =>
  new Promise<void>((resolve, reject) => {
    const open = indexedDB.open(database, 1);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction(store, "readwrite");
      tx.objectStore(store).delete(id);
      tx.oncomplete = () => resolve();
    };
  });

/** A row as another version of the app left it. */
const changeRow = (database: string, store: string, id: string, change: Record<string, unknown>) =>
  new Promise<void>((resolve, reject) => {
    const open = indexedDB.open(database, 1);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction(store, "readwrite");
      const rows = tx.objectStore(store);
      const read = rows.get(id);
      read.onsuccess = () => rows.put({ ...read.result, ...change });
      tx.oncomplete = () => resolve();
    };
  });

describe("RA-7968 a look-up never deletes a reading", () => {
  it("[reading-queue] a success that names no reading is not a receipt, whatever the job lists", async () => {
    const app = await boot((url) =>
      url.includes("export-data")
        ? json({ moistureReadings: Array.from({ length: 30 }, (_, n) => listed(START + n * HOUR)) })
        : json({ ok: true }),
    );
    await addReading(app, "mutation-unnamed");
    expect(await app.readings.drainQueue()).toBe(0);
    expect(await allReadings(app)).toMatchObject([{ id: "mutation-unnamed", payload, status: "pending" }]);
    await app.readings.drainQueue();
    expect(app.posts("/moisture")).toHaveLength(2);
    expect(await allReadings(app)).toHaveLength(1);
  });

  it("[reading-queue] a room-conditions success that names nothing is not a receipt either", async () => {
    let reply: () => Response = () => json({ ok: true });
    const app = await boot(() => reply());
    await app.readings.queueWrite({
      id: "mutation-env",
      type: "environmental-data",
      endpoint: "/api/inspections/job/environmental",
      method: "POST",
      payload: { ambientTemperature: 21, humidityLevel: 60 },
      inspectionId: "job",
    });
    expect(await app.readings.drainQueue()).toBe(0);
    expect(await allReadings(app)).toMatchObject([{ id: "mutation-env", status: "pending" }]);
    reply = () => json({ environmentalData: { id: "e1" } }, 201);
    expect(await app.readings.drainQueue()).toBe(1);
    expect(app.posts("/environmental")).toHaveLength(2);
    expect(await allReadings(app)).toEqual([]);
  });

  it("[reading-queue] a full page that only just reaches the first send proves nothing", async () => {
    let reply: () => Response = lost;
    const page = Array.from({ length: 30 }, (_, n) => ({
      ...listed(n === 29 ? START - 5 * MINUTE : START + (30 - n) * MINUTE),
      location: `Room ${n}`,
    }));
    const app = await boot((url) =>
      url.includes("export-data") ? json({ moistureReadings: page }) : reply(),
    );
    await addReading(app, "mutation-edge");
    await app.readings.drainQueue();
    vi.setSystemTime(START + 25 * HOUR);
    reply = () => json({ moistureReading: { id: "r2" } }, 201);
    await app.readings.drainQueue();
    expect(app.lookups("job")).toHaveLength(1);
    expect(app.posts("/moisture")).toHaveLength(1);
    expect(await app.readings.getFailedEntries("job")).toMatchObject([{ mayBeOnJob: true }]);
  });

  it("[reading-queue] a matching reading listed without a usable date is not proof it is missing", async () => {
    let reply: () => Response = lost;
    const app = await boot((url) =>
      url.includes("export-data")
        ? json({ moistureReadings: [{ ...listed(START), readingDate: null }] })
        : reply(),
    );
    await addReading(app, "mutation-undated");
    await app.readings.drainQueue();
    vi.setSystemTime(START + 25 * HOUR);
    reply = () => json({ moistureReading: { id: "r2" } }, 201);
    await app.readings.drainQueue();
    expect(app.lookups("job")).toHaveLength(1);
    expect(app.posts("/moisture")).toHaveLength(1);
    expect(await app.readings.getFailedEntries("job")).toMatchObject([{ mayBeOnJob: true }]);
  });

  it("[photo-queue] a photo id another account already used is refused out loud, not dropped", async () => {
    const app = await boot(lost);
    await addPhoto(app, "photo-shared");
    await addPhoto(app, "photo-shared");
    expect(await allPhotos(app)).toHaveLength(1);
    await app.signInAs(ownerB);
    await expect(addPhoto(app, "photo-shared")).rejects.toThrow(/was not saved/);
    await app.signInAs(ownerA);
    expect(await allPhotos(app)).toHaveLength(1);
  });

  it("[reading-queue] finds a reading by the text as the server stores it", async () => {
    let reply: () => Response = lost;
    const typed = { location: ` Kitchen & "wet" wall `, surfaceType: "Owner's oak", moistureLevel: 22 };
    const stored = {
      ...typed,
      location: sanitizeString(typed.location, 200),
      surfaceType: sanitizeString(typed.surfaceType, 100),
    };
    expect(stored.location).not.toBe(typed.location.trim());
    const app = await boot((url) =>
      url.includes("export-data") ? json({ moistureReadings: [listed(START + 1000, stored)] }) : reply(),
    );
    await addReading(app, "mutation-text", typed);
    await app.readings.drainQueue();
    vi.setSystemTime(START + 25 * HOUR);
    reply = () => json({ moistureReading: { id: "r2" } }, 201);
    await app.readings.drainQueue();
    expect(app.lookups("job")).toHaveLength(1);
    expect(app.posts("/moisture")).toHaveLength(1);
    expect(await app.readings.getFailedEntries("job")).toMatchObject([{ mayBeOnJob: true }]);
  });
});

describe("RA-7968 a late answer never writes over what happened since", () => {
  it.each([
    ["a lost answer", lost],
    ["a finished-job refusal", finishedJob],
    ["a success that names no reading", () => json({ ok: true })],
  ])("[reading-queue] a reading removed while it was being sent stays removed after %s", async (_name, answer) => {
    const post = heldPost();
    const app = await boot((url) => (url.includes("export-data") ? json({ moistureReadings: [] }) : post.response));
    await addReading(app, "mutation-gone");
    const running = app.readings.drainQueue();
    await vi.waitFor(() => expect(app.posts("/moisture")).toHaveLength(1));
    await removeRow("nir-offline-queue", "sync-queue", "mutation-gone");
    post.answer(answer());
    await running;
    expect(await allReadings(app)).toEqual([]);
  });

  it("[reading-queue] a sketch replaced by a newer save does not come back when its send fails", async () => {
    const post = heldPost();
    const app = await boot(() => post.response);
    await app.readings.enqueueSketchSave("job", {
      floorNumber: 0,
      floorLabel: "Ground Floor",
      editorSessionId: "editor-1",
      clientUpdatedAt: START,
    });
    const running = app.readings.drainQueue();
    await vi.waitFor(() => expect(app.posts("/sketches")).toHaveLength(1));
    await app.readings.discardSupersededSketchSaves("job", 0, "editor-1", Date.now());
    post.answer(lost());
    await running;
    expect(await allReadings(app)).toEqual([]);
  });

  it.each([
    ["older than", -1, 0],
    ["the same as", 0, 0],
    ["newer than", 1, 1],
  ])("[reading-queue] a kept sketch %s the save that was accepted: %i ms, %i left", async (_name, offset, left) => {
    const app = await boot(finishedJob);
    const saved = 1_000_000;
    await app.readings.enqueueSketchSave(
      "job",
      { floorNumber: 0, floorLabel: "Ground Floor", editorSessionId: "editor-1", clientUpdatedAt: saved + offset },
      { jobFinished: true },
    );
    expect(await allReadings(app)).toHaveLength(1);
    await app.readings.discardSupersededSketchSaves("job", 0, "editor-1", saved);
    expect(await allReadings(app)).toHaveLength(left);
  });

  it("[reading-queue] Remove and Retry pressed together never lose a reading that Retry took", async () => {
    let reply: () => Response = finishedJob;
    const app = await boot(() => reply());
    await addReading(app, "mutation-both");
    await app.readings.drainQueue();
    expect(await app.readings.getFailedEntries("job")).toHaveLength(1);
    reply = lost;
    const removing = app.readings.removeFailedEntry("mutation-both");
    const retried = await app.readings.retryFailedEntry("mutation-both");
    await removing;
    await app.readings.drainQueue();
    expect(await allReadings(app)).toHaveLength(retried ? 1 : 0);
  });

  it.each([
    ["a lost answer", lost],
    ["a finished-job refusal", finishedJob],
  ])("[photo-queue] a photo another tab finished with does not come back after %s", async (_name, answer) => {
    const post = heldPost();
    const app = await boot(() => post.response);
    await addPhoto(app, "photo-gone");
    const running = app.photos.drainEvidenceQueue();
    await vi.waitFor(() => expect(app.posts("/photos")).toHaveLength(1));
    await removeRow("ra-evidence-queue", "uploads", "photo-gone");
    post.answer(answer());
    await running;
    expect(await allPhotos(app)).toEqual([]);
  });
});

describe("RA-7968 every kept photo has a way out", () => {
  /** Sent a day ago with the answer lost; the job's list cannot settle it. */
  async function unsettled(list: (app: { hash?: string }) => Response) {
    const known: { hash?: string } = {};
    let sent = 0;
    const app = await boot((_url, init) => {
      if (init?.method === "POST") {
        sent++;
        return sent === 1 ? lost() : json({ photo: { id: "p9" } }, 201);
      }
      return sent > 1
        ? json({ photos: [{ id: "p9", url: "https://files.test/p9", cocoaSha256: known.hash }] })
        : list(known);
    });
    await addPhoto(app, "photo-day-old");
    known.hash = (await allPhotos(app))[0].cocoaSha256;
    await app.photos.drainEvidenceQueue();
    vi.setSystemTime(START + 25 * HOUR);
    return app;
  }

  it.each<[string, (known: { hash?: string }) => Response]>([
    [
      "a photo with the same content is on the job",
      ({ hash }) => json({ photos: [{ id: "p1", url: "https://files.test/p1", cocoaSha256: hash }] }),
    ],
    ["the list leaves out what identifies it", () => json({ photos: [{ id: "p1", url: "https://files.test/p1" }] })],
    ["the list cannot be read", () => json({ error: "down" }, 500)],
    [
      "the page is full",
      () =>
        json({
          photos: Array.from({ length: 500 }, (_, n) => ({
            id: `p${n + 100}`,
            url: `https://files.test/${n}`,
            cocoaSha256: "other",
          })),
        }),
    ],
  ])("[photo-queue] when %s it ends up waiting for the user, and Retry then sends it once", async (_name, list) => {
    const app = await unsettled(list);
    for (let n = 0; n < 6; n++) await app.photos.drainEvidenceQueue();
    expect(app.lookups("job").length).toBeGreaterThan(0);
    expect(app.posts("/photos")).toHaveLength(1);
    expect(await allPhotos(app)).toMatchObject([{ id: "photo-day-old", mayBeOnJob: true }]);
    expect(await app.photos.retryQueuedEvidence("photo-day-old", "job")).toBe(1);
    expect(app.posts("/photos")).toHaveLength(2);
    expect(await allPhotos(app)).toEqual([]);
  });

  it("[photo-queue] a held photo sent again inside the key's life keeps its first-send time", async () => {
    let answer: () => Response = () => json({ ok: true });
    const app = await boot((_url, init) =>
      init?.method === "POST" ? answer() : json({ error: "down" }, 500),
    );
    await addPhoto(app, "photo-early");
    for (let n = 0; n < 6; n++) await app.photos.drainEvidenceQueue();
    expect(await allPhotos(app)).toMatchObject([{ mayBeOnJob: true }]);
    vi.setSystemTime(START + 23 * HOUR);
    answer = lost;
    await app.photos.retryQueuedEvidence("photo-early", "job");
    expect(app.posts("/photos")).toHaveLength(2);
    expect(await allPhotos(app)).toMatchObject([{ postAttemptedAt: new Date(START).toISOString() }]);
  });

  it("[photo-queue] a Retry whose own answer is lost is not repeated by itself a day later", async () => {
    let post: () => Response = () => json({ photo: { id: "p1" } }, 201);
    const app = await boot((_url, init) =>
      init?.method === "POST" ? post() : json({ error: "down" }, 500),
    );
    await addPhoto(app, "photo-named");
    for (let n = 0; n < 6; n++) await app.photos.drainEvidenceQueue();
    expect(await allPhotos(app)).toMatchObject([{ mayBeOnJob: true, serverPhotoId: "p1" }]);
    vi.setSystemTime(START + 25 * HOUR);
    post = lost;
    await app.photos.retryQueuedEvidence("photo-named", "job");
    expect(app.posts("/photos")).toHaveLength(2);
    vi.setSystemTime(START + 50 * HOUR);
    for (let n = 0; n < 6; n++) await app.photos.drainEvidenceQueue();
    expect(app.posts("/photos")).toHaveLength(2);
    expect(await allPhotos(app)).toMatchObject([{ mayBeOnJob: true }]);
  });

  it.each([401, 403])("[photo-queue] a photo stopped by a %s was never processed, so it is not marked as sent", async (status) => {
    const app = await boot(() => json({ error: "no" }, status));
    await addPhoto(app, "photo-stopped");
    await app.photos.drainEvidenceQueue();
    expect(app.posts("/photos")).toHaveLength(1);
    app.boundary.setOfflineSession("user-a");
    await app.boundary.refreshOfflineOwner();
    const [row] = await allPhotos(app);
    expect(row).toMatchObject({ id: "photo-stopped", retryCount: 0 });
    expect(row.postAttemptedAt).toBeUndefined();
  });

  it("[photo-queue] 50 waiting photos do not turn away one kept from a finished job", async () => {
    const app = await boot(() => lost());
    for (let n = 0; n < 50; n++) await addPhoto(app, `photo-waiting-${n}`);
    await expect(addPhoto(app, "photo-parked", { finishedJobRefusal: true })).resolves.toBe("photo-parked");
    await expect(addPhoto(app, "photo-over-cap")).rejects.toThrow(/Evidence queue full/);
  });
});

/**
 * Pressing Retry on work that may be on the job is permission to send it. It
 * says nothing about whether the earlier send arrived, so only an answer from the
 * server may forget that send.
 */
describe("RA-7968 Retry never forgets an earlier send", () => {
  const FIRST = new Date(START).toISOString();

  it("[reading-queue] a warned Retry refused by a finished job looks again after the reopen", async () => {
    let post: () => Response = lost;
    const app = await boot((url) =>
      url.includes("export-data") ? json({ moistureReadings: [listed(START + 1000)] }) : post(),
    );
    await addReading(app, "mutation-open");
    await app.readings.drainQueue();
    vi.setSystemTime(START + 25 * HOUR);
    await app.readings.drainQueue();
    expect(await app.readings.getFailedEntries("job")).toMatchObject([{ mayBeOnJob: true }]);

    post = finishedJob;
    await app.readings.retryFailedEntry("mutation-open");
    await app.readings.drainQueue();
    expect(await app.readings.getFailedEntries("job")).toMatchObject([
      { finishedJobRefusal: true, firstSentAt: FIRST },
    ]);

    post = () => json({ moistureReading: { id: "r2" } }, 201);
    const sent = app.posts("/moisture").length;
    const looked = app.lookups("job").length;
    await app.readings.retryFailedEntry("mutation-open");
    await vi.waitFor(async () =>
      expect(await app.readings.getFailedEntries("job")).toMatchObject([{ mayBeOnJob: true }]),
    );
    expect(app.lookups("job").length).toBeGreaterThan(looked);
    expect(app.posts("/moisture")).toHaveLength(sent);

    // Warned a second time, on an open job, the person's choice is final.
    await app.readings.retryFailedEntry("mutation-open");
    await vi.waitFor(async () => expect(await allReadings(app)).toEqual([]));
  });

  it("[reading-queue] room conditions refused by a finished job still wait for the person after the reopen", async () => {
    let post: () => Response = lost;
    const app = await boot(() => post());
    await app.readings.queueWrite({
      id: "mutation-env",
      type: "environmental-data",
      endpoint: "/api/inspections/job/environmental",
      method: "POST",
      payload: { ambientTemperature: 21, humidityLevel: 60 },
      inspectionId: "job",
    });
    await app.readings.drainQueue();
    vi.setSystemTime(START + 25 * HOUR);
    await app.readings.drainQueue();
    post = finishedJob;
    await app.readings.retryFailedEntry("mutation-env");
    await app.readings.drainQueue();
    const [kept] = await app.readings.getFailedEntries("job");
    expect(kept).toMatchObject({ finishedJobRefusal: true, firstSentAt: FIRST });
    // The panel warns on this before it offers Retry.
    expect(app.readings.mayAlreadyBeOnJob(kept)).toBe(true);
    post = () => json({ environmentalData: { id: "e2" } }, 201);
    await app.readings.retryFailedEntry("mutation-env");
    await vi.waitFor(async () => expect(await allReadings(app)).toEqual([]));
  });

  it("[reading-queue] a warned Retry whose answer is lost is repeated under its key, then asks again a day later", async () => {
    let post: () => Response = lost;
    const app = await boot((url) =>
      url.includes("export-data") ? json({ moistureReadings: [listed(START + 1000)] }) : post(),
    );
    await addReading(app, "mutation-again");
    await app.readings.drainQueue();
    vi.setSystemTime(START + 25 * HOUR);
    await app.readings.drainQueue();
    post = lost;
    await app.readings.retryFailedEntry("mutation-again");
    await vi.waitFor(() => expect(app.posts("/moisture")).toHaveLength(2));
    await vi.waitFor(async () => expect(await allReadings(app)).toMatchObject([{ retryCount: 1 }]));
    vi.setSystemTime(START + 26 * HOUR);
    await app.readings.drainQueue();
    expect(app.posts("/moisture")).toHaveLength(3);
    expect(app.lookups("job")).toHaveLength(1);
    vi.setSystemTime(START + 50 * HOUR);
    await app.readings.drainQueue();
    expect(app.posts("/moisture")).toHaveLength(3);
    expect(await app.readings.getFailedEntries("job")).toMatchObject([
      { mayBeOnJob: true, firstSentAt: FIRST },
    ]);
  });

  it.each([
    ["with its send time", false],
    ["kept by an older version of the app, with no send time", true],
  ])("[photo-queue] a warned Retry refused by a finished job looks again after the reopen, %s", async (_name, older) => {
    let post: () => Response = lost;
    const blob = new Blob(["photo photo-lost"]);
    const app = await boot((_url, init) =>
      init?.method === "POST"
        ? post()
        : json({ photos: [{ id: "p1", url: "https://files.test/p1", fileSize: blob.size }] }),
    );
    await addPhoto(app, "photo-lost", { directRetryKey: "photo-lost", blob });
    await app.photos.drainEvidenceQueue();
    vi.setSystemTime(START + 25 * HOUR);
    await app.photos.drainEvidenceQueue();
    expect(await allPhotos(app)).toMatchObject([{ mayBeOnJob: true }]);
    if (older) await changeRow("ra-evidence-queue", "uploads", "photo-lost", { postAttemptedAt: undefined });

    post = finishedJob;
    await app.photos.retryQueuedEvidence("photo-lost", "job");
    expect(app.posts("/photos")).toHaveLength(2);
    expect(await allPhotos(app)).toMatchObject([{ finishedJobRefusal: true, postAttemptedAt: FIRST }]);

    post = () => json({ photo: { id: "p1" } }, 201);
    const looked = app.lookups("job").length;
    await app.photos.retryQueuedEvidence("photo-lost", "job");
    expect(app.lookups("job").length).toBeGreaterThan(looked);
    expect(app.posts("/photos")).toHaveLength(2);
    expect(await allPhotos(app)).toMatchObject([{ mayBeOnJob: true }]);

    await app.photos.retryQueuedEvidence("photo-lost", "job");
    expect(app.posts("/photos")).toHaveLength(3);
    expect(await allPhotos(app)).toEqual([]);
  });
});
