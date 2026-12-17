/**
 * The job's communication chain of custody is append-only and each row's hash
 * is the SHA-256 of exactly what was sent.
 */
import { createHash } from "crypto";
import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const create = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    jobCommsEvent: { create: (...a: unknown[]) => create(...a), findMany: vi.fn() },
    report: { findUnique: vi.fn().mockResolvedValue({ workspaceId: "ws-1" }) },
  },
}));

import * as chain from "../comms-chain";

const ROOT = join(__dirname, "..", "..", "..");

beforeEach(() => {
  vi.clearAllMocks();
  create.mockResolvedValue({});
});

describe("recordCommsEvent", () => {
  it("stores the SHA-256 of exactly the content sent", async () => {
    const html = "<p>Hello Sam, please sign.</p>";
    await chain.recordCommsEvent({
      reportId: "rep-1",
      kind: "INTRO_AND_AUTHORITY_SENT",
      channel: "EMAIL",
      summary: "sent",
      content: html,
    });
    const data = create.mock.calls[0][0].data;
    expect(data.contentSha256).toBe(createHash("sha256").update(html).digest("hex"));
    expect(data.workspaceId).toBe("ws-1");
    expect(data.actorKind).toBe("system");
  });

  it("a different body gives a different hash", () => {
    expect(chain.sha256Hex("a")).not.toBe(chain.sha256Hex("b"));
  });

  it("an event with nothing sent (a view) has no hash", async () => {
    await chain.recordCommsEvent({
      reportId: "rep-1",
      kind: "AUTHORITY_FORM_VIEWED",
      channel: "PORTAL",
      actorKind: "client",
      summary: "opened",
    });
    expect(create.mock.calls[0][0].data.contentSha256).toBeNull();
  });

  it("a failed write never throws into the action it records", async () => {
    create.mockRejectedValue(new Error("db down"));
    await expect(
      chain.recordCommsEvent({ reportId: "r", kind: "REMINDER_SENT", channel: "EMAIL", summary: "x" }),
    ).resolves.toBeUndefined();
  });
});

describe("append-only", () => {
  it("the module exposes no update or delete path", () => {
    const names = Object.keys(chain);
    expect(names.some((n) => /update|delete|remove|edit/i.test(n))).toBe(false);
  });

  it("no app or lib code updates or deletes a JobCommsEvent row", () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir, { withFileTypes: true })) {
        if (name.name === "node_modules" || name.name === "__tests__") continue;
        const full = join(dir, name.name);
        if (name.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(name.name)) {
          const src = readFileSync(full, "utf8");
          if (/jobCommsEvent\.(update|updateMany|delete|deleteMany|upsert)\b/.test(src)) hits.push(full);
        }
      }
    };
    walk(join(ROOT, "app"));
    walk(join(ROOT, "lib"));
    expect(hits).toEqual([]);
  });

  it("the migration installs a trigger that refuses UPDATE and DELETE", () => {
    const dir = join(ROOT, "prisma", "migrations", "20261217230000_auto_authority_form");
    const sql = readFileSync(join(dir, "migration.sql"), "utf8");
    expect(sql).toMatch(/BEFORE UPDATE OR DELETE ON "JobCommsEvent"/);
    expect(sql).toMatch(/RAISE EXCEPTION 'JobCommsEvent is append-only'/);
  });
});
