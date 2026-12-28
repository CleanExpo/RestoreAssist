// @vitest-environment jsdom
/** RA-7968 - a reading or sketch refused on a finished job is kept, not resent. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bootQueues,
  finishedJob,
  json,
  keyOf,
  otherLocked,
  type Reply,
} from "./helpers/finished-job-queues";

const toastError = vi.hoisted(() => vi.fn());
vi.mock("react-hot-toast", () => ({
  default: Object.assign(vi.fn(), { error: toastError, success: vi.fn() }),
}));

const HOUR = 60 * 60 * 1000;
const START = Date.parse("2026-12-20T00:00:00.000Z");
const reading = { location: "Bedroom", surfaceType: "Timber", moistureLevel: 14 };
const listed = (at: number) => ({
  readingDate: new Date(at).toISOString(),
  location: reading.location,
  material: reading.surfaceType,
  moistureContent: reading.moistureLevel,
});

let uninstall: (() => void) | undefined;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
});
afterEach(() => {
  uninstall?.();
  uninstall = undefined;
  toastError.mockClear();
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
  job: string,
  type: "moisture-reading" | "environmental-data" = "moisture-reading",
  extra: { firstSentAt?: string } = {},
) =>
  app.readings.queueWrite({
    id,
    type,
    endpoint: `/api/inspections/${job}/${type === "moisture-reading" ? "moisture" : "environmental"}`,
    method: "POST",
    payload: reading,
    inspectionId: job,
    ...extra,
  });
const pending = async (app: App, job: string) =>
  (await app.readings.getPendingEntries(job)).filter(
    (e) => e.status === "pending",
  );

describe("a reading that waited for signal", () => {
  it.each(["moisture-reading", "environmental-data"] as const)("%s says how long it waited", async (type) => {
    const app = await boot(() => json({ moistureReading: { id: "r1" }, environmentalData: { id: "e1" } }, 201));
    await addReading(app, "mutation-held", "open", type);
    vi.setSystemTime(START + 2 * HOUR);
    await app.readings.drainQueue();
    const [sent] = app.posts("/open/");
    expect(new Headers(sent[1]?.headers).get("x-restoreassist-held-ms")).toBe(String(2 * HOUR));
  });

  it("is still found on the job by when it arrived, not when it was taken", async () => {
    // Sent once with no answer 25 hours ago; the job lists it as taken long before that.
    let looks = 0;
    const app = await boot((url) => {
      if (!url.includes("export-data")) return json({ moistureReading: { id: "again" } }, 201);
      looks += 1;
      return json({
        moistureReadings: [{ ...listed(START - 30 * HOUR), savedAt: new Date(START).toISOString() }],
      });
    });
    await addReading(app, "mutation-sent", "open", "moisture-reading", { firstSentAt: new Date(START).toISOString() });
    vi.setSystemTime(START + 25 * HOUR);
    await app.readings.drainQueue();
    expect(looks).toBe(1);
    // It may be on the job already, so nobody sends a second one without asking.
    expect(app.posts("/open/moisture")).toHaveLength(0);
    expect(await app.readings.getFailedEntries("open")).toMatchObject([{ mayBeOnJob: true }]);
  });
});

describe("RA-7968 reading queue on a finished job", () => {
  it.each(["moisture-reading", "environmental-data"] as const)(
    "[reading-queue] parks a refused %s at once and still syncs the next job",
    async (type) => {
      const app = await boot((url) =>
        url.includes("/done/")
          ? finishedJob()
          : json({ moistureReading: { id: "r1" } }, 201),
      );
      await addReading(app, "mutation-done", "done", type);
      await addReading(app, "mutation-open", "open", type);

      await app.readings.drainQueue();
      expect(await pending(app, "done")).toHaveLength(0);
      expect(await app.readings.getFailedEntries("done")).toMatchObject([
        { id: "mutation-done", payload: reading, rejectedStatus: 423 },
      ]);
      expect(app.posts("/open/")).toHaveLength(1);

      await app.readings.drainQueue();
      expect(app.posts("/done/")).toHaveLength(1);
    },
  );

  it("[reading-queue] says a refused sketch is on a finished job, not that it needs fixing", async () => {
    const app = await boot(() => finishedJob());
    await app.readings.enqueueSketchSave("done", {
      floorNumber: 0,
      floorLabel: "Ground Floor",
      clientUpdatedAt: START,
    });
    await app.readings.drainQueue();
    expect(await app.readings.getFailedEntries("done")).toHaveLength(1);
    const message = String(toastError.mock.calls[0]?.[0]);
    expect(message).toContain("Ground Floor");
    expect(message).toContain("this job is finished");
    expect(message).not.toContain("Fix the problem");
  });

  it("[reading-queue] control: another 423 parks nothing", async () => {
    const app = await boot(() => otherLocked());
    await addReading(app, "mutation-done", "done");
    await app.readings.drainQueue();
    expect(await pending(app, "done")).toHaveLength(1);
    expect(await app.readings.getFailedEntries("done")).toHaveLength(0);
  });

  it("[reading-queue] control: a 403 still stops the queue", async () => {
    const app = await boot(() => json({ error: "no" }, 403));
    await addReading(app, "mutation-one", "done");
    await addReading(app, "mutation-two", "open");
    await app.readings.drainQueue();
    expect(app.posts("/open/")).toHaveLength(0);
    expect(await app.readings.getFailedEntries()).toHaveLength(0);
  });

  it("[reading-queue] Retry sends once with the original key and content, then parks again", async () => {
    const app = await boot(() => finishedJob());
    await addReading(app, "mutation-done", "done");
    await app.readings.drainQueue();
    expect(await app.readings.retryFailedEntry("mutation-done")).toBe(true);
    await vi.waitFor(() => expect(app.posts("/done/")).toHaveLength(2));
    const [first, second] = app.posts("/done/");
    expect(keyOf(second)).toBe("mutation-done");
    expect(keyOf(first)).toBe(keyOf(second));
    expect(second[1]?.body).toBe(first[1]?.body);
    await vi.waitFor(async () =>
      expect(await app.readings.getFailedEntries("done")).toHaveLength(1),
    );
    await app.readings.drainQueue();
    expect(app.posts("/done/")).toHaveLength(2);
  });

  it("[reading-queue] Retry clears the old refusal and tells the screen", async () => {
    let reply: () => Response = finishedJob;
    const app = await boot(() => reply());
    await addReading(app, "mutation-done", "done");
    await app.readings.drainQueue();
    expect(await app.readings.getFailedEntries("done")).toHaveLength(1);
    reply = () => json({ error: "later" }, 503);
    const { SYNC_QUEUE_CHANGED_EVENT } = await import(
      "@/lib/offline/sync-status-event"
    );
    // Let the refusal's own delayed signal pass, so only Retry's is counted.
    await new Promise((done) => setTimeout(done, 80));
    const changed = vi.fn();
    window.addEventListener(SYNC_QUEUE_CHANGED_EVENT, changed);
    await app.readings.retryFailedEntry("mutation-done");
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
    window.removeEventListener(SYNC_QUEUE_CHANGED_EVENT, changed);
    expect((await pending(app, "done"))[0]?.rejectedStatus).toBeUndefined();
  });

  it("[reading-queue] Retry during a running drain still sends, exactly once", async () => {
    let release: () => void = () => {};
    let finished = true;
    const app = await boot(async (url) => {
      if (url.includes("/slow/"))
        await new Promise<void>((done) => {
          release = done;
        });
      return url.includes("/done/") && finished
        ? finishedJob()
        : json({ moistureReading: { id: "r1" } }, 201);
    });
    await addReading(app, "mutation-done", "done");
    await app.readings.drainQueue();
    expect(await app.readings.getFailedEntries("done")).toHaveLength(1);
    finished = false;
    await addReading(app, "mutation-slow", "slow");
    const running = app.readings.drainQueue();
    await vi.waitFor(() => expect(app.posts("/slow/")).toHaveLength(1));
    await app.readings.retryFailedEntry("mutation-done");
    release();
    await running;
    await vi.waitFor(() => expect(app.posts("/done/")).toHaveLength(2));
    await vi.waitFor(async () =>
      expect(await pending(app, "done")).toHaveLength(0),
    );
    expect(app.posts("/done/")).toHaveLength(2);
  });

  it("[reading-queue] an older identical reading never deletes a parked one", async () => {
    let reply: () => Response = finishedJob;
    const app = await boot((url) =>
      url.includes("export-data")
        ? json({ moistureReadings: [listed(START - 24 * HOUR)] })
        : reply(),
    );
    await addReading(app, "mutation-done", "done");
    await app.readings.drainQueue();
    expect(await app.readings.getFailedEntries("done")).toHaveLength(1);
    vi.setSystemTime(START + 25 * HOUR);
    reply = () => json({ error: "weak signal" }, 503);
    await app.readings.retryFailedEntry("mutation-done");
    await vi.waitFor(async () =>
      expect((await pending(app, "done"))[0]?.retryCount).toBe(1),
    );
    vi.setSystemTime(START + 50 * HOUR);
    reply = () => json({ moistureReading: { id: "r1" } }, 201);
    await app.readings.drainQueue();
    expect(app.lookups("done")).toHaveLength(1);
    expect(app.posts("/done/")).toHaveLength(3);
    expect(await pending(app, "done")).toHaveLength(0);
  });

  it("[reading-queue] yesterday's identical reading does not delete an ordinary unsent one", async () => {
    let reply: () => Response = () => json({ error: "down" }, 503);
    const app = await boot((url) =>
      url.includes("export-data")
        ? json({ moistureReadings: [listed(START - 24 * HOUR)] })
        : reply(),
    );
    await addReading(app, "mutation-open", "open");
    await app.readings.drainQueue();
    vi.setSystemTime(START + 25 * HOUR);
    reply = () => json({ moistureReading: { id: "r1" } }, 201);
    await app.readings.drainQueue();
    expect(app.lookups("open")).toHaveLength(1);
    expect(app.posts("/open/")).toHaveLength(2);
    expect(await pending(app, "open")).toHaveLength(0);
  });

  it("[reading-queue] two identical parked readings: saving one never deletes the other", async () => {
    let mode: "finished" | "weak" | "open" = "finished";
    const saved: number[] = [];
    const app = await boot((url) => {
      if (url.includes("export-data"))
        return json({ moistureReadings: saved.map(listed) });
      if (mode === "finished") return finishedJob();
      if (mode === "weak") return json({ error: "weak signal" }, 503);
      saved.push(Date.now());
      return json({ moistureReading: { id: `r${saved.length}` } }, 201);
    });
    await addReading(app, "mutation-spot-1", "done");
    await addReading(app, "mutation-spot-2", "done");
    await app.readings.drainQueue();
    expect(await app.readings.getFailedEntries("done")).toHaveLength(2);
    vi.setSystemTime(START + 25 * HOUR);
    mode = "weak";
    await app.readings.retryFailedEntry("mutation-spot-1");
    await app.readings.retryFailedEntry("mutation-spot-2");
    await vi.waitFor(async () => {
      const rows = await pending(app, "done");
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.retryCount >= 1)).toBe(true);
    });
    vi.setSystemTime(START + 50 * HOUR);
    mode = "open";
    await app.readings.drainQueue();
    expect(app.lookups("done")).toHaveLength(2);
    expect(saved).toHaveLength(1);
    // The saved one looks the same, so the other waits for the user.
    const kept = await app.readings.getFailedEntries("done");
    expect(kept).toMatchObject([{ mayBeOnJob: true, payload: reading }]);
    await app.readings.retryFailedEntry(kept[0].id);
    await vi.waitFor(() => expect(saved).toHaveLength(2));
    await vi.waitFor(async () =>
      expect(await app.readings.getPendingEntries("done")).toHaveLength(0),
    );
    expect(await app.readings.getFailedEntries("done")).toHaveLength(0);
  });

  it("[reading-queue] a send stopped before it left does not start the 23-hour clock", async () => {
    let reply: () => Response = () => json({ error: "no" }, 403);
    const app = await boot(() => reply());
    await addReading(app, "mutation-open", "open");
    await app.readings.drainQueue();
    app.boundary.setOfflineSession("user-a");
    await app.boundary.refreshOfflineOwner();
    expect((await pending(app, "open"))[0]?.firstSentAt).toBeUndefined();
    reply = () => json({ error: "down" }, 503);
    await app.readings.drainQueue();
    expect((await pending(app, "open"))[0]?.firstSentAt).toBe(
      new Date(START).toISOString(),
    );
  });

  it("[reading-queue] Retry after an ordinary failure still looks for the saved reading first", async () => {
    const app = await boot((url) =>
      url.includes("export-data")
        ? json({ moistureReadings: [listed(START + 1000)] })
        : json({ error: "lost answer" }, 503),
    );
    await addReading(app, "mutation-open", "open");
    for (let n = 0; n < 6; n++) await app.readings.drainQueue();
    expect(await app.readings.getFailedEntries("open")).toHaveLength(1);
    expect(app.posts("/open/")).toHaveLength(5);
    vi.setSystemTime(START + 25 * HOUR);
    await app.readings.retryFailedEntry("mutation-open");
    await vi.waitFor(async () =>
      expect(await pending(app, "open")).toHaveLength(0),
    );
    expect(app.posts("/open/")).toHaveLength(5);
    expect(app.lookups("open")).toHaveLength(1);
    expect(await app.readings.getFailedEntries("open")).toMatchObject([
      { mayBeOnJob: true },
    ]);
  });

  it("[reading-queue] regression: a reading the server saved after it was queued is not sent again", async () => {
    let reply: () => Response = () => json({ error: "lost answer" }, 503);
    const app = await boot((url) =>
      url.includes("export-data")
        ? json({ moistureReadings: [listed(START + 1000)] })
        : reply(),
    );
    await addReading(app, "mutation-open", "open");
    await app.readings.drainQueue();
    vi.setSystemTime(START + 25 * HOUR);
    reply = () => json({ moistureReading: { id: "r2" } }, 201);
    await app.readings.drainQueue();
    expect(app.posts("/open/")).toHaveLength(1);
    expect(await pending(app, "open")).toHaveLength(0);
    expect(app.lookups("open")).toHaveLength(1);
    expect(await app.readings.getFailedEntries("open")).toMatchObject([
      { mayBeOnJob: true },
    ]);
  });

  it("[reading-queue] a failed live send counts as an earlier send, so a day later the job is checked first", async () => {
    const app = await boot((url) =>
      url.includes("export-data")
        ? json({ moistureReadings: [listed(START + 1000)] })
        : json({ moistureReading: { id: "r2" } }, 201),
    );
    await addReading(app, "mutation-live", "open", "moisture-reading", {
      firstSentAt: new Date(START).toISOString(),
    });
    vi.setSystemTime(START + 25 * HOUR);
    await app.readings.drainQueue();
    expect(app.posts("/open/")).toHaveLength(0);
    expect(await pending(app, "open")).toHaveLength(0);
    expect(app.lookups("open")).toHaveLength(1);
    expect(await app.readings.getFailedEntries("open")).toMatchObject([
      { mayBeOnJob: true },
    ]);
  });

  it("[reading-queue] a refusal does not wipe an earlier send whose answer was lost", async () => {
    let reply: () => Response = () => json({ error: "lost answer" }, 503);
    const app = await boot((url) =>
      url.includes("export-data")
        ? json({ moistureReadings: [listed(START + 1000)] })
        : reply(),
    );
    await addReading(app, "mutation-done", "done");
    await app.readings.drainQueue();
    reply = finishedJob;
    await app.readings.drainQueue();
    expect(await app.readings.getFailedEntries("done")).toHaveLength(1);
    vi.setSystemTime(START + 25 * HOUR);
    reply = () => json({ moistureReading: { id: "r2" } }, 201);
    await app.readings.retryFailedEntry("mutation-done");
    await vi.waitFor(async () =>
      expect(await pending(app, "done")).toHaveLength(0),
    );
    expect(app.posts("/done/")).toHaveLength(2);
    expect(app.lookups("done")).toHaveLength(1);
    expect(await app.readings.getFailedEntries("done")).toMatchObject([
      { mayBeOnJob: true },
    ]);
  });

  it("[reading-queue] an identical reading saved minutes before the first send is never taken for this one", async () => {
    let reply: () => Response = () => json({ error: "lost answer" }, 503);
    const app = await boot((url) =>
      url.includes("export-data")
        ? json({ moistureReadings: [listed(START - 5 * 60 * 1000)] })
        : reply(),
    );
    await addReading(app, "mutation-open", "open");
    await app.readings.drainQueue();
    vi.setSystemTime(START + 25 * HOUR);
    reply = () => json({ moistureReading: { id: "r2" } }, 201);
    await app.readings.drainQueue();
    // Kept, not deleted and not sent blindly: only the user can tell.
    expect(app.posts("/open/")).toHaveLength(1);
    expect(await app.readings.getFailedEntries("open")).toMatchObject([
      { id: "mutation-open", mayBeOnJob: true },
    ]);
    await app.readings.retryFailedEntry("mutation-open");
    await vi.waitFor(async () =>
      expect(await app.readings.getPendingEntries("open")).toHaveLength(0),
    );
    expect(app.posts("/open/")).toHaveLength(2);
    expect(app.lookups("open")).toHaveLength(1);
  });

  it("[reading-queue] a busy job's newest 30 readings cannot prove an older one is missing", async () => {
    let reply: () => Response = () => json({ error: "lost answer" }, 503);
    const newer = Array.from({ length: 30 }, (_, n) => ({
      ...listed(START + (n + 1) * HOUR),
      location: `Room ${n}`,
    }));
    const app = await boot((url) =>
      url.includes("export-data") ? json({ moistureReadings: newer }) : reply(),
    );
    await addReading(app, "mutation-open", "open");
    await app.readings.drainQueue();
    vi.setSystemTime(START + 40 * HOUR);
    reply = () => json({ moistureReading: { id: "r2" } }, 201);
    await app.readings.drainQueue();
    expect(app.posts("/open/")).toHaveLength(1);
    expect(await app.readings.getFailedEntries("open")).toMatchObject([
      { mayBeOnJob: true },
    ]);
    expect(app.lookups("open")).toHaveLength(1);
  });

  it("[reading-queue] a failed look-up a day later is not read as an empty job", async () => {
    let listing: () => Response = () => json({ error: "down" }, 503);
    let reply: () => Response = () => json({ error: "lost answer" }, 503);
    const app = await boot((url) =>
      url.includes("export-data") ? listing() : reply(),
    );
    await addReading(app, "mutation-open", "open");
    await app.readings.drainQueue();
    vi.setSystemTime(START + 25 * HOUR);
    reply = () => json({ moistureReading: { id: "r2" } }, 201);
    await app.readings.drainQueue();
    expect(app.posts("/open/")).toHaveLength(1);
    listing = () => json({ moistureReadings: [] });
    await app.readings.drainQueue();
    expect(app.posts("/open/")).toHaveLength(2);
    expect(await app.readings.getPendingEntries("open")).toHaveLength(0);
    expect(app.lookups("open")).toHaveLength(2);
  });

  it("[reading-queue] a room-conditions reading whose answer was lost a day ago waits for the user", async () => {
    let reply: () => Response = () => json({ error: "lost answer" }, 503);
    const app = await boot(() => reply());
    await addReading(app, "mutation-env", "open", "environmental-data");
    await app.readings.drainQueue();
    vi.setSystemTime(START + 25 * HOUR);
    reply = () => json({ environmentalData: { id: "e2" } }, 201);
    await app.readings.drainQueue();
    expect(app.posts("/open/")).toHaveLength(1);
    expect(await app.readings.getFailedEntries("open")).toMatchObject([
      { id: "mutation-env", mayBeOnJob: true },
    ]);
    await app.readings.retryFailedEntry("mutation-env");
    await vi.waitFor(async () =>
      expect(await app.readings.getPendingEntries("open")).toHaveLength(0),
    );
    expect(app.posts("/open/")).toHaveLength(2);
  });

  it("[reading-queue] control: a day-old room-conditions reading that was never sent just sends", async () => {
    const app = await boot(() => json({ environmentalData: { id: "e1" } }, 201));
    await addReading(app, "mutation-env", "open", "environmental-data");
    vi.setSystemTime(START + 25 * HOUR);
    await app.readings.drainQueue();
    expect(app.posts("/open/")).toHaveLength(1);
    expect(await app.readings.getPendingEntries("open")).toHaveLength(0);
  });

  it("[reading-queue] a sketch refused with another 423 is not treated as a finished job", async () => {
    const app = await boot(() => otherLocked());
    const save = (clientUpdatedAt: number) =>
      app.readings.enqueueSketchSave("open", {
        floorNumber: 0,
        floorLabel: "Ground Floor",
        editorSessionId: "editor-1",
        clientUpdatedAt,
      });
    await save(START);
    await app.readings.drainQueue();
    expect(await app.readings.getFailedEntries("open")).toHaveLength(1);
    await app.readings.discardSupersededSketchSaves("open", 0, "editor-1", Date.now());
    expect(await app.readings.getFailedEntries("open")).toHaveLength(1);
  });
});
