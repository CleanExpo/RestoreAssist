// @vitest-environment jsdom
/**
 * RA-7968 - every short order of events a queued capture can meet, played
 * against a server that keeps an Idempotency-Key for a day. Whatever the order:
 *
 *   1. a second copy is saved only by a send the person chose after a warning;
 *   2. a capture leaves the device only once the server has it;
 *   3. once the job is open and the server answers, it can always be sent.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bootQueues, finishedJob, json, keyOf } from "./helpers/finished-job-queues";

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

const HOUR = 60 * 60 * 1000;
const KEY_LIFE = 24 * HOUR;
/** Raise locally to search longer orders; 4 keeps the suite quick. */
const LENGTH = Number(process.env.RA7968_SEQUENCE_LENGTH ?? 4);

/**
 * One step. All but "day" are an attempt: Retry when the capture is waiting for
 * the person, otherwise the queue's own send. "down" is the server failing until
 * the queue gives up.
 */
const STEPS = ["ok", "saved-but-lost", "lost", "down", "finished", "day"] as const;
type Step = (typeof STEPS)[number];

const orders = Array.from({ length: STEPS.length ** LENGTH }, (_, n) =>
  Array.from({ length: LENGTH }, (_, place) => STEPS[Math.floor(n / STEPS.length ** place) % STEPS.length]),
);

type Row = { id: string; at: number; body: Record<string, unknown> };
type Kind = "moisture" | "environmental" | "photo" | "photo without a hash";

let uninstall: (() => void) | undefined;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-12-20T00:00:00.000Z"));
});
afterEach(() => {
  uninstall?.();
  uninstall = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function play(kind: Kind, step: (run: (order: Step[], job: string) => Promise<void>) => Promise<void>) {
  const isPhoto = kind.startsWith("photo");
  let answer: Step = "ok";
  let rows: Row[] = [];
  let keys = new Map<string, { at: number; body: unknown }>();
  /** The person was warned and chose to send; spent by a save or a refusal. */
  let chosen = false;
  let extraCopies = 0;

  const app = await bootQueues(async (url, init) => {
    if (init?.method !== "POST") {
      return isPhoto
        ? json({ photos: rows.map((row) => ({ id: row.id, url: `https://files.test/${row.id}`, ...row.body })) })
        : json({
            moistureReadings: rows.map((row) => ({ readingDate: new Date(row.at).toISOString(), ...row.body })),
          });
    }
    const key = keyOf([url, init]) as string;
    const known = keys.get(key);
    if (known && Date.now() - known.at < KEY_LIFE) {
      return answer === "ok" ? json(known.body, 201) : json({ error: "lost" }, 503);
    }
    if (answer === "finished") {
      chosen = false;
      return finishedJob();
    }
    if (answer === "lost" || answer === "down") return json({ error: "lost" }, 503);
    if (rows.length > 0 && !chosen) extraCopies++;
    chosen = false;
    const id = `row-${rows.length + 1}`;
    let body: Record<string, unknown> = {};
    if (isPhoto) {
      const form = init.body as FormData;
      const hash = form.get("cocoaSha256");
      body = { fileSize: (form.get("file") as File).size, cocoaSha256: hash ?? null };
    } else if (kind === "moisture") {
      const sent = JSON.parse(String(init.body));
      body = { location: sent.location, material: sent.surfaceType, moistureContent: sent.moistureLevel };
    }
    rows.push({ id, at: Date.now(), body });
    const receipt = isPhoto
      ? { photo: { id } }
      : kind === "moisture"
        ? { moistureReading: { id } }
        : { environmentalData: { id } };
    keys.set(key, { at: Date.now(), body: receipt });
    return answer === "ok" ? json(receipt, 201) : json({ error: "lost" }, 503);
  });
  uninstall = app.uninstall;

  // One send at a time, as the browser's own lock gives.
  let tail: Promise<unknown> = Promise.resolve();
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request: (_name: unknown, _options: unknown, work: (lock: object) => unknown) => {
        const run = tail.then(() => work({}));
        tail = run.catch(() => undefined);
        return run;
      },
    },
  });

  const onDevice = async (job: string) =>
    isPhoto
      ? (await app.photos.getQueuedEvidenceForInspection(job))[0]
      : (await app.readings.getPendingEntries(job))[0];

  const attempt = async (job: string) => {
    const kept = await onDevice(job);
    if (!kept) return;
    if ("blob" in kept) {
      const waiting = Boolean(kept.mayBeOnJob || kept.finishedJobRefusal || kept.retryCount >= 5);
      if (!waiting) return void (await app.photos.drainEvidenceQueue());
      if (kept.mayBeOnJob) chosen = true;
      await app.photos.retryQueuedEvidence(kept.id, job);
      return;
    }
    if (kept.status === "failed") {
      if (app.readings.mayAlreadyBeOnJob(kept)) chosen = true;
      await app.readings.retryFailedEntry(kept.id);
      await vi.waitFor(() => tail);
      return;
    }
    await app.readings.drainQueue();
  };

  await step(async (order, job) => {
    rows = [];
    keys = new Map();
    chosen = false;
    extraCopies = 0;
    const story = `${kind}: ${order.join(", ")}`;
    if (isPhoto) {
      const input = {
        inspectionId: job,
        blob: new Blob([`photo ${job}`]),
        filename: "p.webp",
        mimeType: "image/webp",
      };
      await app.photos.queueEvidenceUpload(
        kind === "photo" ? { ...input, id: `photo-${job}` } : { ...input, directRetryKey: `photo-${job}` },
      );
    } else {
      await app.readings.queueWrite({
        id: `reading-${job}`,
        type: kind === "moisture" ? "moisture-reading" : "environmental-data",
        endpoint: `/api/inspections/${job}/${kind}`,
        method: "POST",
        payload: { location: "Bedroom", surfaceType: "Timber", moistureLevel: 14 },
        inspectionId: job,
      });
    }

    const check = async (after: string) => {
      expect(extraCopies, `${story} - saved twice without asking, after ${after}`).toBe(0);
      if (!(await onDevice(job))) {
        expect(rows.length, `${story} - gone from the device but not saved, after ${after}`).toBeGreaterThan(0);
      }
    };
    for (const next of order) {
      if (next === "day") {
        vi.setSystemTime(Date.now() + 25 * HOUR);
        continue;
      }
      answer = next;
      for (let n = 0; n < (next === "down" ? 6 : 1); n++) await attempt(job);
      await check(next);
    }
    answer = "ok";
    for (let n = 0; n < 8 && (await onDevice(job)); n++) await attempt(job);
    await check("the job is open again");
    expect(await onDevice(job), `${story} - cannot be sent on an open job`).toBeUndefined();
  });
}

it.each<[string, Kind]>([
  ["[reading-queue]", "moisture"],
  ["[reading-queue]", "environmental"],
  ["[photo-queue]", "photo"],
  ["[photo-queue]", "photo without a hash"],
])(
  "%s %s: no order of answers, refusals, days and Retries loses it, strands it or saves it twice unasked",
  async (_id, kind) => {
    let played = 0;
    await play(kind, async (run) => {
      for (const order of orders) await run(order, `job-${played++}`);
    });
    expect(played).toBe(STEPS.length ** LENGTH);
  },
  600_000,
);
