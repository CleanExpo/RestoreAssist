// @vitest-environment jsdom
/** RA-7968 - a photo refused on a finished job is kept, and never blocks other jobs. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bootQueues,
  finishedJob,
  json,
  keyOf,
  otherLocked,
  type Reply,
} from "./helpers/finished-job-queues";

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
const addPhoto = (
  app: App,
  id: string,
  job: string,
  extra: Record<string, unknown> = {},
) =>
  app.photos.queueEvidenceUpload({
    id,
    inspectionId: job,
    blob: new Blob([`photo ${id}`]),
    filename: `${id}.webp`,
    mimeType: "image/webp",
    ...extra,
  });
const saves = (init?: RequestInit) =>
  init?.method === "POST"
    ? json({ photo: { id: "p1" } }, 201)
    : json({
        photos: [
          { id: "p1", url: "https://files.test/p1", cocoaSha256: "other" },
        ],
      });

describe("RA-7968 photo queue on a finished job", () => {
  it("[photo-queue] marks a refused photo, sends it no more, and still uploads the next job's", async () => {
    const app = await boot((url, init) =>
      url.includes("/done/") ? finishedJob() : saves(init),
    );
    await addPhoto(app, "photo-done", "done");
    await addPhoto(app, "photo-open", "open");
    expect(await app.photos.drainEvidenceQueue()).toBe(1);
    expect(
      await app.photos.getQueuedEvidenceForInspection("done"),
    ).toMatchObject([
      { id: "photo-done", finishedJobRefusal: true, retryCount: 0 },
    ]);
    await app.photos.drainEvidenceQueue();
    expect(app.posts("/done/")).toHaveLength(1);
  });

  it("[photo-queue] control: another 423 marks nothing", async () => {
    const app = await boot(() => otherLocked());
    await addPhoto(app, "photo-done", "done");
    await app.photos.drainEvidenceQueue();
    const [row] = await app.photos.getQueuedEvidenceForInspection("done");
    expect(row).toMatchObject({ retryCount: 1 });
    expect(row).not.toHaveProperty("finishedJobRefusal", true);
  });

  it("[photo-queue] Retry sends a marked photo once under its original key", async () => {
    let finished = true;
    const app = await boot((_url, init) =>
      finished ? finishedJob() : saves(init),
    );
    await addPhoto(app, "photo-done", "done");
    await app.photos.drainEvidenceQueue();
    expect(
      await app.photos.getQueuedEvidenceForInspection("done"),
    ).toMatchObject([{ finishedJobRefusal: true }]);
    finished = false;
    expect(await app.photos.retryQueuedEvidence("photo-done", "done")).toBe(1);
    expect(app.posts("/done/").map(keyOf)).toEqual(["photo-done", "photo-done"]);
    expect(
      await app.photos.getQueuedEvidenceForInspection("done"),
    ).toHaveLength(0);
  });

  it("[photo-queue] a photo can be saved already marked, and is not sent", async () => {
    const app = await boot(() => finishedJob());
    await addPhoto(app, "photo-done", "done", { finishedJobRefusal: true });
    await app.photos.drainEvidenceQueue();
    expect(app.posts("/done/")).toHaveLength(0);
    expect(
      await app.photos.getQueuedEvidenceForInspection("done"),
    ).toMatchObject([{ finishedJobRefusal: true }]);
  });

  it("[photo-queue] 50 marked photos do not stop a capture for another job", async () => {
    const app = await boot(() => finishedJob());
    for (let n = 0; n < 50; n++) await addPhoto(app, `photo-done-${n}`, "done");
    await app.photos.drainEvidenceQueue();
    await expect(addPhoto(app, "photo-open", "open")).resolves.toBe(
      "photo-open",
    );
  });

  it("[photo-queue] a marked photo is not counted as pending", async () => {
    const app = await boot(() => finishedJob());
    await addPhoto(app, "photo-done", "done");
    await app.photos.drainEvidenceQueue();
    expect(await app.photos.getQueuedEvidenceCount(true)).toBe(0);
  });

  it("[photo-queue] a no-hash photo refused on its first send uploads 25 hours later", async () => {
    let finished = true;
    const app = await boot((_url, init) =>
      finished ? finishedJob() : saves(init),
    );
    await addPhoto(app, "photo-done", "done", { directRetryKey: "photo-done" });
    await app.photos.drainEvidenceQueue();
    vi.setSystemTime(START + 25 * HOUR);
    finished = false;
    expect(await app.photos.retryQueuedEvidence("photo-done", "done")).toBe(1);
    expect(app.posts("/done/")).toHaveLength(2);
  });

  it("[photo-queue] a lost live upload counts as an earlier send", async () => {
    const app = await boot(() => finishedJob());
    await addPhoto(app, "photo-done", "done", {
      directRetryKey: "photo-done",
      liveSentAt: new Date(START - HOUR).toISOString(),
    });
    await app.photos.drainEvidenceQueue();
    expect(
      await app.photos.getQueuedEvidenceForInspection("done"),
    ).toMatchObject([
      {
        finishedJobRefusal: true,
        postAttemptedAt: new Date(START - HOUR).toISOString(),
      },
    ]);
  });

  it("[photo-queue] a marked photo is counted as needing attention", async () => {
    const app = await boot(() => finishedJob());
    await addPhoto(app, "photo-done", "done");
    await app.photos.drainEvidenceQueue();
    await addPhoto(app, "photo-open", "open");
    expect(await app.photos.getFinishedJobEvidenceCount(true)).toBe(1);
    expect(await app.photos.getQueuedEvidenceCount(true)).toBe(1);
  });

  it("[photo-queue] an earlier send keeps its stamp after a refusal", async () => {
    let reply: () => Response = () => json({ error: "lost answer" }, 503);
    const app = await boot(() => reply());
    await addPhoto(app, "photo-done", "done");
    await app.photos.drainEvidenceQueue();
    reply = finishedJob;
    await app.photos.drainEvidenceQueue();
    expect(
      await app.photos.getQueuedEvidenceForInspection("done"),
    ).toMatchObject([
      {
        finishedJobRefusal: true,
        postAttemptedAt: new Date(START).toISOString(),
      },
    ]);
  });

  it("[photo-queue] Retry during a running drain still sends, exactly once", async () => {
    let release: () => void = () => {};
    let finished = true;
    const app = await boot(async (url, init) => {
      if (url.includes("/slow/") && init?.method === "POST")
        await new Promise<void>((done) => {
          release = done;
        });
      return url.includes("/done/") && finished ? finishedJob() : saves(init);
    });
    await addPhoto(app, "photo-done", "done");
    await app.photos.drainEvidenceQueue();
    finished = false;
    await addPhoto(app, "photo-slow", "slow");
    const running = app.photos.drainEvidenceQueue();
    await vi.waitFor(() => expect(app.posts("/slow/")).toHaveLength(1));
    const retry = app.photos.retryQueuedEvidence("photo-done", "done");
    await new Promise((done) => setTimeout(done, 20));
    release();
    await running;
    expect(await retry).toBe(1);
    expect(app.posts("/done/")).toHaveLength(2);
  });

  /** A direct upload with no hash, sent a day ago with the answer lost. */
  async function lostNoHashPhoto(photos: unknown[]) {
    let arrived = false;
    const app = await boot((_url, init) => {
      if (init?.method !== "POST")
        return json({
          photos: arrived
            ? [...photos, { id: "p9", url: "https://files.test/p9" }]
            : photos,
        });
      if (Date.now() === START) return json({ error: "lost answer" }, 503);
      arrived = true;
      return json({ photo: { id: "p9" } }, 201);
    });
    await addPhoto(app, "photo-lost", "open", { directRetryKey: "photo-lost" });
    await app.photos.drainEvidenceQueue();
    vi.setSystemTime(START + 25 * HOUR);
    return app;
  }
  const size = new Blob(["photo photo-lost"]).size;
  const row = (extra: Record<string, unknown>) => ({
    id: "p1",
    url: "https://files.test/p1",
    cocoaSha256: null,
    ...extra,
  });

  it.each([
    ["no photos at all", []],
    ["only photos of another size", [row({ fileSize: size + 1 })]],
    ["only a photo that carries a hash", [row({ fileSize: size, cocoaSha256: "other" })]],
  ])("[photo-queue] a no-hash photo is sent when the job holds %s", async (_name, photos) => {
    const app = await lostNoHashPhoto(photos);
    expect(await app.photos.drainEvidenceQueue()).toBe(1);
    expect(app.lookups("open").length).toBeGreaterThan(0);
    expect(app.posts("/open/")).toHaveLength(2);
  });

  it.each([
    ["one of its size", row({ fileSize: size })],
    ["one of unknown size", row({})],
  ])("[photo-queue] a no-hash photo that may be %s on the job waits, then Retry sends it", async (_name, photo) => {
    const app = await lostNoHashPhoto([photo]);
    await app.photos.drainEvidenceQueue();
    expect(app.lookups("open").length).toBeGreaterThan(0);
    expect(app.posts("/open/")).toHaveLength(1);
    expect(await app.photos.getQueuedEvidenceForInspection("open")).toMatchObject([
      { id: "photo-lost", mayBeOnJob: true },
    ]);
    expect(await app.photos.retryQueuedEvidence("photo-lost", "open")).toBe(1);
    expect(app.posts("/open/")).toHaveLength(2);
  });
});
