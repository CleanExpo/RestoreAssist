// @vitest-environment jsdom
/** RA-9362 - a reading that waited for signal keeps the time it was taken, or asks. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bootQueues, json, ownerA } from "@/lib/__tests__/helpers/finished-job-queues";
import { capturedAt, TAKEN_AT_HEADER } from "@/lib/offline/captured-at";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** The server's clock. The device's is `device` ahead of it. */
const START = Date.parse("2026-12-20T00:00:00.000Z");

let server = START;
let device = 0;
let uninstall: (() => void) | undefined;
const at = (serverTime: number, ahead = device) => {
  server = serverTime;
  device = ahead;
  vi.setSystemTime(server + device);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  localStorage.clear();
  at(START, 0);
});
afterEach(() => {
  uninstall?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Check = () => unknown;
async function boot(check: Check = () => ({ owner: ownerA, serverTime: server })) {
  const app = await bootQueues(() =>
    json({ moistureReading: { id: "m1" }, environmentalData: { id: "e1" } }, 201),
  );
  uninstall = app.uninstall;
  const scripted = app.fetchMock.getMockImplementation()!;
  let answer = check;
  app.fetchMock.mockImplementation(async (url, init) =>
    url === "/api/auth/offline-context" ? json(answer()) : scripted(url, init),
  );
  await app.boundary.refreshOfflineOwner();
  const clock = await import("@/lib/offline/device-clock");
  return { ...app, clock, answerWith: (next: Check) => { answer = next; } };
}
type App = Awaited<ReturnType<typeof boot>>;

const save = (app: App, id: string, extra: object = {}, type: "moisture-reading" | "environmental-data" = "moisture-reading") =>
  app.readings.queueWrite({
    id,
    type,
    endpoint: "/api/inspections/job/moisture",
    method: "POST",
    payload: { location: "Bedroom" },
    inspectionId: "job",
    ...extra,
  });
const sentTimes = (app: App) =>
  app.posts("/job/").map(([, init]) => Number(new Headers(init?.headers).get(TAKEN_AT_HEADER)));
const failed = (app: App) => app.readings.getFailedEntries("job");

describe("the time a queued reading is sent with", () => {
  it.each(["moisture-reading", "environmental-data"] as const)("%s: when Save was pressed", async (type) => {
    const app = await boot();
    await save(app, "a", {}, type);
    at(START + 2 * HOUR);
    await app.readings.drainQueue();
    expect(sentTimes(app)).toEqual([START]);
  });

  it("does not count the time a first request spent failing", async () => {
    const app = await boot();
    const taken = app.clock.captureMoment();
    at(START + 4 * MIN); // the request hung, then the reading was queued
    await save(app, "a", { taken });
    at(START + HOUR);
    await app.readings.drainQueue();
    expect(sentTimes(app)).toEqual([START]);
  });

  it.each([-3 * HOUR, 3 * HOUR, 30 * DAY])("corrects a clock that is steadily wrong by %d ms", async (ahead) => {
    const app = await boot();
    at(START, ahead);
    await app.boundary.refreshOfflineOwner();
    await save(app, "a");
    at(START + 5 * HOUR);
    await app.readings.drainQueue();
    expect(sentTimes(app)).toEqual([START]);
  });

  it("allows for a clock that drifts by seconds", async () => {
    const app = await boot();
    await save(app, "a");
    at(START + DAY, 10_000);
    await app.readings.drainQueue();
    expect(sentTimes(app)).toEqual([START]);
  });

  it("keeps a reading that waited longer than 90 days at its own time", async () => {
    const app = await boot();
    await save(app, "a");
    at(START + 120 * DAY);
    await app.readings.drainQueue();
    expect(sentTimes(app)).toEqual([START]);
  });

  it("does not move the time when the send itself is slow", async () => {
    const app = await boot();
    await save(app, "a");
    at(START + HOUR);
    const answered = app.fetchMock.getMockImplementation()!;
    app.fetchMock.mockImplementation(async (url, init) => {
      if (init?.method === "POST") at(server + 3 * MIN);
      return answered(url, init);
    });
    await app.readings.drainQueue();
    expect(sentTimes(app)).toEqual([START]);
  });
});

describe("a time that can't be trusted", () => {
  it.each([
    ["forward", 3 * HOUR],
    ["back", -3 * HOUR],
    ["forward a day", DAY],
  ])("asks when the clock was put %s before sending", async (_name, ahead) => {
    const app = await boot();
    await save(app, "a");
    at(START + 5 * HOUR, ahead);
    await app.readings.drainQueue();
    expect(app.posts("/job/")).toHaveLength(0);
    expect(await failed(app)).toMatchObject([{ id: "a", checkTime: true, retryCount: 0 }]);
  });

  it("asks when the clock was put back before the reading was taken", async () => {
    const app = await boot();
    at(START + HOUR, -3 * HOUR);
    await save(app, "a");
    at(START + 5 * HOUR, 0);
    await app.readings.drainQueue();
    expect(app.posts("/job/")).toHaveLength(0);
    expect(await failed(app)).toMatchObject([{ checkTime: true }]);
  });

  it("sends the time shown once the person confirms it, whatever the clock did", async () => {
    const app = await boot();
    await save(app, "a");
    at(START + 120 * DAY, 3 * HOUR);
    await app.readings.drainQueue();
    expect(await failed(app)).toHaveLength(1);
    expect(await app.readings.retryFailedEntry("a", app.readings.retryQuestions((await failed(app))[0]))).toBe(true);
    await vi.waitFor(() => expect(sentTimes(app)).toEqual([START]));
    await vi.waitFor(async () => expect(await failed(app)).toEqual([]));
  });

  it("does not send a confirmed time that is still to come", async () => {
    const app = await boot();
    at(START, 3 * HOUR);
    await save(app, "a"); // taken "3 hours from now"
    at(START + HOUR, 0);
    await app.readings.drainQueue();
    await app.readings.retryFailedEntry("a", app.readings.retryQuestions((await failed(app))[0]));
    await app.readings.drainQueue();
    expect(app.posts("/job/")).toHaveLength(0);
    const [entry] = await failed(app);
    expect(entry).toMatchObject({ checkTime: true });
    expect(entry.timeConfirmed).toBeUndefined();
  });

  it("waits, with its retries intact, when the server gives no time", async () => {
    const app = await boot();
    await save(app, "a");
    app.answerWith(() => ({ owner: ownerA }));
    await app.readings.drainQueue();
    expect(app.posts("/job/")).toHaveLength(0);
    expect(await app.readings.getPendingEntries("job")).toMatchObject([{ status: "pending", retryCount: 0 }]);
    app.answerWith(() => ({ owner: ownerA, serverTime: server }));
    await app.readings.drainQueue();
    expect(sentTimes(app)).toEqual([START]);
  });

  it("holds back only the reading in doubt", async () => {
    const app = await boot();
    await save(app, "doubtful");
    at(START + HOUR, 3 * HOUR);
    await app.boundary.refreshOfflineOwner();
    await save(app, "sound");
    at(START + 2 * HOUR);
    await app.readings.drainQueue();
    expect(sentTimes(app)).toEqual([START + HOUR]);
    expect(await failed(app)).toMatchObject([{ id: "doubtful" }]);
  });
});

describe("measuring the clock", () => {
  it("ignores an answer too slow to place the server's time", async () => {
    const { clock } = await boot();
    clock.noteServerTime(START + DAY, START, START + 2 * MIN, 2 * MIN);
    expect(clock.captureMoment().clockOffsetMs).toBe(0);
    expect(() => clock.takenAtOnServer(clock.captureMoment(), false)).toThrow(clock.ServerTimeUnavailableError);
  });

  it("treats an entry from before the time was recorded as unchecked", async () => {
    const { clock, readings } = await boot();
    const old = { queuedAt: new Date(START).toISOString() } as never;
    expect(() => clock.takenAtOnServer(readings.readingMoment(old), false)).toThrow(clock.ReadingTimeUncertainError);
    expect(clock.takenAtOnServer(readings.readingMoment(old), true)).toBe(START);
  });

  it("ignores an answer during which the clock was changed", async () => {
    const { clock } = await boot();
    // 45 s fast, then put right while the answer took 45 s: no time seemed to pass.
    clock.noteServerTime(START, START + 45_000, START + 45_000, 45_000);
    expect(() => clock.takenAtOnServer(clock.captureMoment(), false)).toThrow(clock.ServerTimeUnavailableError);
    clock.noteServerTime(START, START + 15_000, START + 15_000, 15_000);
    expect(() => clock.takenAtOnServer(clock.captureMoment(), false)).toThrow(clock.ServerTimeUnavailableError);
  });

  it("times the check until all of the answer is here", async () => {
    const app = await boot();
    const ticks = vi.spyOn(performance, "now").mockReturnValue(0);
    const answered = app.fetchMock.getMockImplementation()!;
    app.fetchMock.mockImplementation(async (url, init) => {
      const response = await answered(url, init);
      if (url !== "/api/auth/offline-context") return response;
      const read = response.json.bind(response);
      // The rest takes 90 s, and the clock goes back by 90 s meanwhile.
      response.json = async () => {
        at(server + 90_000, device - 90_000);
        ticks.mockReturnValue(90_000);
        return read();
      };
      return response;
    });
    await app.boundary.refreshOfflineOwner();
    expect(app.clock.takenAtHeader(app.clock.captureMoment())).toEqual({});
    ticks.mockRestore();
  });

  it("counts how far out the clock could have been when the reading was taken", async () => {
    const { clock } = await boot();
    // 60 s fast, but a 20 s answer made it look like 50. Put back to 35 s fast since.
    at(START + 20_000, MIN);
    clock.noteServerTime(START + 20_000, START + MIN, START + MIN + 20_000, 20_000);
    const moment = clock.captureMoment();
    expect(moment.clockOffsetMs).toBe(-50_000);
    at(START + HOUR, 35_000);
    clock.noteServerTime(server, Date.now(), Date.now(), 0);
    expect(() => clock.takenAtOnServer(moment, false)).toThrow(clock.ReadingTimeUncertainError);
  });

  it("asks when a slow answer could be hiding a changed clock", async () => {
    const { clock } = await boot();
    const moment = clock.captureMoment();
    // 25 s forward since, which a 16 s answer makes look like 17.
    at(START + MIN, 25_000);
    clock.noteServerTime(START + MIN, START + MIN + 9_000, START + MIN + 25_000, 16_000);
    expect(() => clock.takenAtOnServer(moment, false)).toThrow(clock.ReadingTimeUncertainError);
  });
});

describe("a reading sent as soon as it is saved", () => {
  const ticks = (ms: number) => vi.spyOn(performance, "now").mockReturnValue(ms);
  const sent = (app: App) => Number(app.clock.takenAtHeader(app.clock.captureMoment())[TAKEN_AT_HEADER]);
  afterEach(() => vi.restoreAllMocks());

  it("says when Save was pressed, by the server's clock", async () => {
    ticks(0);
    at(START, 3 * HOUR);
    const app = await boot();
    at(START + HOUR);
    ticks(HOUR);
    expect(sent(app)).toBe(START + HOUR);
  });

  it("says nothing when the clock has jumped since it was measured, or never was", async () => {
    ticks(0);
    const app = await boot();
    at(START + HOUR, 90_000);
    ticks(HOUR);
    expect(app.clock.takenAtHeader(app.clock.captureMoment())).toEqual({});
    app.clock.noteServerTime(undefined, START, START, 0);
    expect(app.clock.takenAtHeader(app.clock.captureMoment())).toEqual({});
  });

  it("says nothing when a slow check and a small jump could add up to too much", async () => {
    ticks(0);
    const { clock } = await boot();
    at(START + 12_000, 0);
    clock.noteServerTime(START, START, START + 12_000, 12_000);
    at(START + MIN, -15_000);
    ticks(48_000);
    expect(clock.takenAtHeader(clock.captureMoment())).toEqual({});
  });

  it("vouches for no time once the clock is behind the page's timer", async () => {
    ticks(0);
    const app = await boot();
    at(START + HOUR, -MIN);
    ticks(HOUR);
    expect(app.clock.captureMoment().clockOffsetMs).toBeUndefined();
  });
});

it("asks when the clock moved by a minute and a half while waiting", async () => {
  const app = await boot();
  await save(app, "a");
  at(START + HOUR, 90_000);
  await app.readings.drainQueue();
  expect(app.posts("/job/")).toHaveLength(0);
  expect(await failed(app)).toMatchObject([{ checkTime: true }]);
});

it("finds a reading whose answer was lost, on a phone whose clock runs hours fast", async () => {
  const app = await boot();
  at(START, 3 * HOUR);
  await app.boundary.refreshOfflineOwner();
  await save(app, "a", {
    payload: { location: "Bedroom", surfaceType: "timber", moistureLevel: 9 },
    firstSentAt: new Date(Date.now()).toISOString(),
  });
  const answered = app.fetchMock.getMockImplementation()!;
  const arrivedAt = new Date(START).toISOString();
  app.fetchMock.mockImplementation(async (url, init) =>
    String(url).endsWith("/export-data")
      ? json({ moistureReadings: [{ readingDate: arrivedAt, arrivedAt, location: "Bedroom", material: "timber", moistureContent: 9 }] })
      : answered(url, init),
  );
  at(START + 25 * HOUR);
  await app.readings.drainQueue();
  expect(app.posts("/job/")).toHaveLength(0);
  expect(await failed(app)).toMatchObject([{ id: "a", mayBeOnJob: true }]);
});

it("finds it when the clock was put right between saving and the lost send", async () => {
  at(START, -HOUR);
  const app = await boot();
  await save(app, "a", { payload: { location: "Bedroom", surfaceType: "timber", moistureLevel: 9 } });
  at(START + MIN, 0);
  await app.readings.drainQueue();
  const answered = app.fetchMock.getMockImplementation()!;
  app.fetchMock.mockImplementation(async (url, init) => {
    if (String(url).endsWith("/moisture")) throw new TypeError("connection lost");
    if (!String(url).endsWith("/export-data")) return answered(url, init);
    // Taken two hours before it arrived: only the arrival says which send it was.
    const row = { location: "Bedroom", material: "timber", moistureContent: 9 };
    return json({
      moistureReadings: [
        { ...row, readingDate: new Date(START - HOUR).toISOString(), arrivedAt: new Date(START + MIN).toISOString() },
      ],
    });
  });
  expect(await failed(app)).toMatchObject([{ checkTime: true }]);
  await app.readings.retryFailedEntry("a", app.readings.retryQuestions((await failed(app))[0]));
  await app.readings.drainQueue();
  const sends = app.posts("/job/moisture").length;
  expect(sends).toBeGreaterThan(0);
  at(START + 25 * HOUR);
  await app.readings.drainQueue();
  expect(app.posts("/job/moisture")).toHaveLength(sends);
  expect(await failed(app)).toMatchObject([{ id: "a", mayBeOnJob: true }]);
});

it.each(["moisture-reading", "environmental-data"] as const)(
  "%s: a send's key ages by the server's clock, not one that was fast at the time",
  async (type) => {
    const app = await boot();
    await save(app, "a", { timeConfirmed: true }, type);
    const answered = app.fetchMock.getMockImplementation()!;
    app.fetchMock.mockImplementation(async (url, init) => {
      if (init?.method === "POST") throw new TypeError("connection lost");
      return answered(url, init);
    });
    at(START + MIN, 3 * HOUR);
    await app.readings.drainQueue();
    expect(app.posts("/job/")).toHaveLength(1);
    // Put right since: this clock counts 22 hours from that send, the server 25.
    at(START + 25 * HOUR, 0);
    await app.readings.drainQueue();
    expect(app.posts("/job/")).toHaveLength(1);
    expect(await failed(app)).toMatchObject([{ id: "a", mayBeOnJob: true }]);
  },
);

it.each(["moisture-reading", "environmental-data"] as const)(
  "%s: a resend the person allowed is dated by the clock as it was at that send",
  async (type) => {
    const app = await boot();
    await save(app, "a", { firstSentAt: new Date(START).toISOString() }, type);
    at(START + MIN, 3 * HOUR);
    await app.readings.drainQueue();
    const [shown] = await failed(app);
    expect(shown).toMatchObject({ checkTime: true });
    // A check with no usable time, then the person confirms, then a good check.
    app.answerWith(() => ({ owner: ownerA }));
    await app.boundary.refreshOfflineOwner();
    await app.readings.retryFailedEntry("a", app.readings.retryQuestions(shown));
    await app.readings.drainQueue();
    expect(app.posts("/job/")).toHaveLength(0);
    app.answerWith(() => ({ owner: ownerA, serverTime: server }));
    const answered = app.fetchMock.getMockImplementation()!;
    app.fetchMock.mockImplementation(async (url, init) => {
      if (init?.method === "POST") throw new TypeError("connection lost");
      return answered(url, init);
    });
    await app.readings.drainQueue();
    expect(app.posts("/job/")).toHaveLength(1);
    at(START + 25 * HOUR, 0);
    await app.readings.drainQueue();
    expect(app.posts("/job/")).toHaveLength(1);
    expect(await failed(app)).toMatchObject([{ id: "a", mayBeOnJob: true }]);
  },
);

it("an old question on another tab can't answer a newer warning", async () => {
  const app = await boot();
  await save(app, "a", {}, "environmental-data");
  at(START + HOUR, 90_000);
  await app.readings.drainQueue();
  const otherTab = app.readings.retryQuestions((await failed(app))[0]);
  const answered = app.fetchMock.getMockImplementation()!;
  app.fetchMock.mockImplementation(async (url, init) => {
    if (init?.method === "POST") throw new TypeError("connection lost");
    return answered(url, init);
  });
  await app.readings.retryFailedEntry("a", otherTab);
  await vi.waitFor(() => expect(app.posts("/job/")).toHaveLength(1));
  await app.readings.drainQueue();
  at(START + 26 * HOUR);
  const sends = app.posts("/job/").length;
  await app.readings.drainQueue();
  const [now] = await failed(app);
  expect(now).toMatchObject({ mayBeOnJob: true });
  // The other tab still shows the first question, which said nothing about a copy on the job.
  expect(await app.readings.retryFailedEntry("a", otherTab)).toBe(false);
  expect(app.posts("/job/")).toHaveLength(sends);
  expect(await app.readings.retryFailedEntry("a", app.readings.retryQuestions(now))).toBe(true);
});

it("finds a resend after a slow clock was put right before the live save was lost", async () => {
  at(START, -3 * HOUR);
  const app = await boot();
  at(START + MIN, 0);
  // The live save: pressed after the clock was put right, and lost.
  const taken = app.clock.captureMoment();
  await save(app, "a", {
    taken: { ...taken, clockOffsetMs: 3 * HOUR },
    firstSentAt: new Date(Date.now()).toISOString(),
    payload: { location: "Bedroom", surfaceType: "timber", moistureLevel: 16 },
  });
  const arrivedAt = new Date(START + 2 * MIN).toISOString();
  const answered = app.fetchMock.getMockImplementation()!;
  app.fetchMock.mockImplementation(async (url, init) => {
    if (init?.method === "POST") throw new TypeError("connection lost");
    if (!String(url).endsWith("/export-data")) return answered(url, init);
    return json({
      moistureReadings: [{ readingDate: arrivedAt, arrivedAt, location: "Bedroom", material: "timber", moistureContent: 16 }],
    });
  });
  await app.readings.drainQueue();
  at(START + 2 * MIN);
  await app.readings.retryFailedEntry("a", app.readings.retryQuestions((await failed(app))[0]));
  await app.readings.drainQueue();
  const sends = app.posts("/job/").length;
  expect(sends).toBeGreaterThan(0);
  at(START + 25 * HOUR);
  await app.readings.drainQueue();
  expect(app.posts("/job/")).toHaveLength(sends);
  expect(await failed(app)).toMatchObject([{ id: "a", mayBeOnJob: true }]);
});

it("a retry pressed where the time was never shown leaves it waiting for the answer", async () => {
  const app = await boot();
  await save(app, "a");
  at(START + HOUR, 2 * HOUR);
  await app.readings.drainQueue();
  expect(await app.readings.retryFailedEntry("a")).toBe(false);
  expect(await failed(app)).toMatchObject([{ checkTime: true }]);
  expect(await app.readings.retryFailedEntry("a", app.readings.retryQuestions((await failed(app))[0]))).toBe(true);
});

it("says a reading may be on the job when its time needs checking after a lost answer", async () => {
  const app = await boot();
  await save(app, "sent", { firstSentAt: new Date(START).toISOString() });
  await save(app, "new");
  at(START + MIN, 2 * HOUR);
  await app.readings.drainQueue();
  const byId = new Map((await failed(app)).map((e) => [e.id, app.readings.mayAlreadyBeOnJob(e)]));
  expect(byId).toEqual(new Map([["sent", true], ["new", false]]));
});

describe("what the server accepts", () => {
  const read = (value?: string) =>
    capturedAt(new Headers(value === undefined ? {} : { [TAKEN_AT_HEADER]: value }), START);
  it("keeps the arrival time only when nothing was sent", () => {
    expect(read()).toEqual({ ok: true, at: undefined });
  });
  it("takes a past time, however old, and never a later one than now", () => {
    expect(read(String(START - 200 * DAY))).toEqual({ ok: true, at: new Date(START - 200 * DAY) });
    expect(read(String(START + 10_000))).toEqual({ ok: true, at: new Date(START) });
  });
  it.each(["", "0", "-5", "soon", "1e9", String(START + MIN)])("refuses '%s'", (value) => {
    expect(read(value)).toEqual({ ok: false });
  });
});
