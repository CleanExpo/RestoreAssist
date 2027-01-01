/**
 * Route-safety sweep: the Ascora import must not write another business's rows.
 *
 * AscoraJob.ascoraJobId and HistoricalJob (source, externalId) are unique across
 * every tenant. The old route used a plain upsert on those keys, so a second
 * business whose Ascora account returned the same job id updated the first
 * business's job. These tests cover the helper and pin the route to it.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  upsertOwnedAscoraJob,
  upsertOwnedHistoricalJob,
} from "@/lib/ascora/owned-upserts";

type Row = Record<string, unknown>;

/** A tiny in-memory table with the unique key the schema has (no tenant in it). */
function fakeTable(keyOf: (r: Row) => string, ownerField: string) {
  const rows = new Map<string, Row>();
  return {
    rows,
    async updateMany(args: { where: Row; data: Row }) {
      let count = 0;
      for (const row of rows.values()) {
        const hit = Object.entries(args.where).every(([k, v]) => row[k] === v);
        if (hit) {
          Object.assign(row, args.data);
          count++;
        }
      }
      return { count };
    },
    async create(args: { data: Row }) {
      const key = keyOf(args.data);
      if (rows.has(key)) throw Object.assign(new Error("unique"), { code: "P2002" });
      rows.set(key, { ...args.data });
      return args.data;
    },
    owner: (key: string) => rows.get(key)?.[ownerField],
  };
}

function fakeDb() {
  const ascoraJob = fakeTable((r) => String(r.ascoraJobId), "integrationId");
  const historicalJob = fakeTable(
    (r) => `${r.source}:${r.externalId}`,
    "tenantId",
  );
  return { ascoraJob, historicalJob };
}

describe("upsertOwnedAscoraJob", () => {
  it("creates, then updates its own row", async () => {
    const db = fakeDb();
    const args = { integrationId: "int-A", ascoraJobId: "J1", create: { totalExTax: 1 }, update: { totalExTax: 2 } };
    expect(await upsertOwnedAscoraJob(db, args)).toBe("written");
    expect(await upsertOwnedAscoraJob(db, args)).toBe("written");
    expect(db.ascoraJob.rows.get("J1")?.totalExTax).toBe(2);
  });

  it("leaves another integration's job untouched and reports it foreign", async () => {
    const db = fakeDb();
    await upsertOwnedAscoraJob(db, { integrationId: "int-A", ascoraJobId: "J1", create: { totalExTax: 100 }, update: {} });
    const result = await upsertOwnedAscoraJob(db, {
      integrationId: "int-B",
      ascoraJobId: "J1",
      create: { totalExTax: 999 },
      update: { totalExTax: 999 },
    });
    expect(result).toBe("foreign");
    expect(db.ascoraJob.rows.get("J1")).toMatchObject({ integrationId: "int-A", totalExTax: 100 });
  });

  it("rethrows an error that is not a unique-key clash", async () => {
    const db = fakeDb();
    db.ascoraJob.create = async () => {
      throw new Error("connection lost");
    };
    await expect(
      upsertOwnedAscoraJob(db, { integrationId: "i", ascoraJobId: "J", create: {}, update: {} }),
    ).rejects.toThrow("connection lost");
  });
});

describe("upsertOwnedHistoricalJob", () => {
  it("does not overwrite a job another tenant holds under the same source and id", async () => {
    const db = fakeDb();
    await upsertOwnedHistoricalJob(db, { tenantId: "t-A", source: "ascora", externalId: "X", create: { totalExTax: 50 }, update: {} });
    const result = await upsertOwnedHistoricalJob(db, {
      tenantId: "t-B",
      source: "ascora",
      externalId: "X",
      create: { totalExTax: 7 },
      update: { totalExTax: 7 },
    });
    expect(result).toBe("foreign");
    expect(db.historicalJob.rows.get("ascora:X")).toMatchObject({ tenantId: "t-A", totalExTax: 50 });
  });
});

/**
 * Source guard: the route must go through the helpers. Control cases prove the
 * check fires on the old shape.
 */
export function routeViolations(source: string): string[] {
  const found: string[] = [];
  if (/(?:\)|prisma)\s*\.ascoraJob\.upsert\s*\(/.test(source)) found.push("ascoraJob.upsert on a global key");
  if (/(?:\)|prisma)\s*\.historicalJob\.upsert\s*\(/.test(source)) found.push("historicalJob.upsert on a global key");
  const findMany = source.match(/ascoraJob\.findMany\(\{[\s\S]*?\n\s*\}\)/);
  if (findMany && !/integrationId/.test(findMany[0])) found.push("ascoraJob.findMany with no integrationId");
  if (!/upsertOwnedAscoraJob\(/.test(source)) found.push("route does not call upsertOwnedAscoraJob");
  if (!/upsertOwnedHistoricalJob\(/.test(source)) found.push("route does not call upsertOwnedHistoricalJob");
  return found;
}

describe("ascora sync route", () => {
  const route = readFileSync(path.join(__dirname, "..", "route.ts"), "utf8");

  it("has no write keyed on a global unique id", () => {
    expect(routeViolations(route)).toEqual([]);
  });

  it("control: the old shape is flagged", () => {
    const old = `await (prisma as any).ascoraJob.upsert({ where: { ascoraJobId: job.jobId } });
      await (prisma as any).historicalJob.upsert(upsertArgs);
      await (prisma as any).ascoraJob.findMany({
        where: { ascoraJobId: { in: ids } },
      });`;
    expect(routeViolations(old).length).toBeGreaterThanOrEqual(3);
  });
});
