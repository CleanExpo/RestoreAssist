import { beforeEach, describe, expect, it } from "vitest";
import {
  WARNED_WINDOW,
  emitRenderEvent,
  resetRenderEventWarnings,
  type RenderEvent,
  type RenderEventLogger,
} from "../render-event";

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
  organisationId: "org_1",
  actorUserId: "user_1",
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
    expect(info[0][1]).toMatchObject({ docType: "report", organisationId: "org_1", actorUserId: "user_1", pages: 4 });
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
    emitRenderEvent({ ...degradedEvent, organisationId: "org_2" }, logger);
    expect(info).toHaveLength(6);
    expect(warn).toHaveLength(2);
    expect(warn.map(([, p]) => p.organisationId)).toEqual(["org_1", "org_2"]);
    expect(warn[0][1]).toEqual({ docType: "report", organisationId: "org_1", part: "logo", reason: "timeout" });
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
      organisationId: "invalid",
      actorUserId: "invalid",
      docType: "unknown",
      logoOutcome: "unknown",
      degraded: [{ part: "logo", reason: "other" }],
    });
    expect(warn).toHaveLength(1);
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
    emitRenderEvent({ ...base, organisationId: "org_first", degraded }, logger);
    for (let i = 0; i < WARNED_WINDOW - 1; i++) emitRenderEvent({ ...base, organisationId: `org_${i}`, degraded }, logger);
    emitRenderEvent({ ...base, organisationId: "org_first", degraded }, logger);
    expect(warn).toHaveLength(WARNED_WINDOW);
    emitRenderEvent({ ...base, organisationId: "org_extra", degraded }, logger);
    emitRenderEvent({ ...base, organisationId: "org_first", degraded }, logger);
    expect(warn.filter((p) => p[1].organisationId === "org_first")).toHaveLength(2);
  });
});
