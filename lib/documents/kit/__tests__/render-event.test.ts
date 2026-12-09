import { beforeEach, describe, expect, it } from "vitest";
import {
  WARNED_WINDOW,
  emitRenderEvent,
  resetRenderEventWarnings,
  type RenderEvent,
  type RenderEventLogger,
} from "../render-event";

/** A Prisma cuid()-shaped id: "c" plus 24 lowercase base-36 characters. */
const cuid = (n: number | string) => `c${String(n).padStart(24, "0")}`;
const ORG_1 = cuid(1);
const ORG_2 = cuid(2);
const USER_1 = cuid("u1");

function capture() {
  const info: Array<[string, Record<string, unknown>]> = [];
  const warn: Array<[string, Record<string, unknown>]> = [];
  const logger: RenderEventLogger = {
    info: (m, p) => {
      info.push([m, p]);
    },
    warn: (m, p) => {
      warn.push([m, p]);
    },
  };
  return { logger, info, warn };
}

const base: RenderEvent = {
  docType: "report",
  organisationId: ORG_1,
  actorUserId: USER_1,
  pages: 4,
  bytes: 120_000,
  durationMs: 850,
  logoOutcome: "ok",
  degraded: [],
};

describe("RA-9029 render event (AC-8)", () => {
  beforeEach(() => {
    resetRenderEventWarnings();
  });

  it("emits one event with exactly the agreed fields", () => {
    const { logger, info, warn } = capture();
    emitRenderEvent(base, logger);
    expect(info).toHaveLength(1);
    expect(info[0][0]).toBe("[document-render]");
    expect(Object.keys(info[0][1]).sort()).toEqual(
      ["actorUserId", "bytes", "degraded", "docType", "durationMs", "logoOutcome", "organisationId", "pages"].sort(),
    );
    expect(info[0][1]).toMatchObject({ docType: "report", organisationId: ORG_1, actorUserId: USER_1, pages: 4 });
    expect(warn).toHaveLength(0);
  });

  it("never copies extra input properties (customer content) into the log", () => {
    const { logger, info, warn } = capture();
    const leaky = { ...base, clientName: "Alex Example", degraded: [{ part: "logo", reason: "timeout", note: "x" }] };
    emitRenderEvent(leaky as unknown as RenderEvent, logger);
    const all = JSON.stringify([info, warn]);
    expect(all).not.toContain("Alex Example");
    expect(all).not.toContain("note");
  });

  it("logs a degradation at warn once per organisation per process", () => {
    const { logger, info, warn } = capture();
    const degradedEvent: RenderEvent = { ...base, logoOutcome: "timeout", degraded: [{ part: "logo", reason: "timeout" }] };
    for (let i = 0; i < 5; i++) emitRenderEvent(degradedEvent, logger);
    emitRenderEvent({ ...degradedEvent, organisationId: ORG_2 }, logger);
    expect(info).toHaveLength(6);
    expect(warn).toHaveLength(2);
    expect(warn.map(([, p]) => p.organisationId)).toEqual([ORG_1, ORG_2]);
    expect(warn[0][1]).toEqual({ docType: "report", organisationId: ORG_1, part: "logo", reason: "timeout" });
  });

  it("a second kind of degradation for the same organisation still warns", () => {
    const { logger, warn } = capture();
    emitRenderEvent({ ...base, degraded: [{ part: "logo", reason: "timeout" }] }, logger);
    emitRenderEvent({ ...base, degraded: [{ part: "colour", reason: "low-contrast" }] }, logger);
    expect(warn).toHaveLength(2);
  });

  it("never throws, even when the logger does", () => {
    const throwing: RenderEventLogger = {
      info: () => {
        throw new Error("sink down");
      },
      warn: () => {
        throw new Error("sink down");
      },
    };
    expect(() => emitRenderEvent(base, throwing)).not.toThrow();
  });

  it("records an unusable count as -1 rather than a misleading number", () => {
    const { logger, info } = capture();
    emitRenderEvent({ ...base, pages: Number.NaN, bytes: -5, durationMs: Infinity }, logger);
    expect(info[0][1]).toMatchObject({ pages: -1, bytes: -1, durationMs: -1 });
  });

  it("refuses fractional or unsafe counts instead of rounding them into plausible values", () => {
    const { logger, info } = capture();
    emitRenderEvent({ ...base, pages: 0.5, bytes: 9007199254740992, durationMs: 12.6 }, logger);
    expect(info[0][1]).toMatchObject({ pages: -1, bytes: -1, durationMs: 13 });
  });

  it("free text in a reason, id or outcome never reaches either log", () => {
    const { logger, info, warn } = capture();
    const secret = "Alex Example private note";
    emitRenderEvent(
      {
        ...base,
        organisationId: secret,
        actorUserId: secret,
        docType: secret,
        logoOutcome: secret,
        degraded: [{ part: secret, reason: secret }],
      } as unknown as RenderEvent,
      logger,
    );
    const all = JSON.stringify([info, warn]);
    expect(all).not.toContain("Alex");
    expect(info[0][1]).toMatchObject({
      organisationId: expect.stringMatching(/^digest:[0-9a-f]{12}$/),
      actorUserId: expect.stringMatching(/^digest:[0-9a-f]{12}$/),
      docType: "unknown",
      logoOutcome: "unknown",
      degraded: [{ part: "logo", reason: "other" }],
    });
    expect(warn).toHaveLength(1);
  });

  it("an id that is not a real cuid never reaches either log, even a name with no spaces", () => {
    const { logger, info, warn } = capture();
    emitRenderEvent(
      { ...base, organisationId: "AlexExample", actorUserId: "JaneDoe", degraded: [{ part: "logo", reason: "timeout" }] },
      logger,
    );
    const all = JSON.stringify([info, warn]);
    expect(all).not.toContain("AlexExample");
    expect(all).not.toContain("JaneDoe");
    expect(info[0][1].organisationId).toMatch(/^digest:[0-9a-f]{12}$/);
    expect(info[0][1].actorUserId).toMatch(/^digest:[0-9a-f]{12}$/);
    // Uppercase, wrong length or wrong first letter are not cuids either.
    for (const bad of [cuid(1).toUpperCase(), `${cuid(1)}x`, cuid(1).slice(1), `d${cuid(1).slice(1)}`]) {
      const c = capture();
      emitRenderEvent({ ...base, organisationId: bad }, c.logger);
      expect(c.info[0][1].organisationId).toMatch(/^digest:/);
    }
  });

  it("system is accepted as the actor, never as the organisation; a missing actor is invalid", () => {
    const { logger, info } = capture();
    emitRenderEvent({ ...base, actorUserId: "system", organisationId: "system" }, logger);
    emitRenderEvent({ ...base, actorUserId: undefined as unknown as string, organisationId: null }, logger);
    expect(info[0][1]).toMatchObject({ actorUserId: "system", organisationId: expect.stringMatching(/^digest:/) });
    expect(info[1][1]).toMatchObject({ actorUserId: "invalid", organisationId: null });
  });

  it("a failing info sink does not stop the degradation warning", () => {
    const warn: Array<Record<string, unknown>> = [];
    const logger: RenderEventLogger = {
      info: () => {
        throw new Error("info sink down");
      },
      warn: (_m, p) => {
        warn.push(p);
      },
    };
    emitRenderEvent({ ...base, degraded: [{ part: "logo", reason: "timeout" }] }, logger);
    expect(warn).toHaveLength(1);
  });

  it("dedupes within a bounded window, then restarts it", () => {
    const { logger, warn } = capture();
    const degraded = [{ part: "logo" as const, reason: "timeout" as const }];
    emitRenderEvent({ ...base, organisationId: cuid("first"), degraded }, logger);
    for (let i = 0; i < WARNED_WINDOW - 1; i++) emitRenderEvent({ ...base, organisationId: cuid(i), degraded }, logger);
    emitRenderEvent({ ...base, organisationId: cuid("first"), degraded }, logger);
    expect(warn).toHaveLength(WARNED_WINDOW);
    emitRenderEvent({ ...base, organisationId: cuid("extra"), degraded }, logger);
    emitRenderEvent({ ...base, organisationId: cuid("first"), degraded }, logger);
    expect(warn.filter((p) => p[1].organisationId === cuid("first"))).toHaveLength(2);
  });
});
