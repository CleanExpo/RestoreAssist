/**
 * RA-8011 Slice C: test SQL waits until the database has left a transaction.
 *
 * Under load the socket bridge could report a failed transaction's ROLLBACK as
 * done before the engine ran it; SQL sent straight in then hit "current
 * transaction is aborted" and failed every later test in the file (seen in the
 * orphan and stage-history suites). These cases set that state up directly.
 */
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { engineSql } from "./helpers/lead-db";

let engine: PGlite;

beforeEach(async () => {
  engine = new PGlite();
  await engine.exec("BEGIN");
  await expect(engine.exec(`SELECT * FROM "NoSuchTable"`)).rejects.toThrow();
  expect(engine.isInTransaction()).toBe(true);
});
afterEach(async () => {
  await engine.close();
});

describe("RA-8011 test database SQL", () => {
  const rollBackLate = () =>
    new Promise<void>((resolve) =>
      setTimeout(() => void engine.exec("ROLLBACK").then(() => resolve()), 50),
    );

  it("runs a query only after the aborted transaction's ROLLBACK has reached the engine", async () => {
    const late = rollBackLate();
    const rows = (await engineSql(engine).query<{ one: number }>("SELECT 1 AS one")).rows;
    expect(rows).toEqual([{ one: 1 }]);
    await late;
  });

  it("runs statements only after the aborted transaction's ROLLBACK has reached the engine", async () => {
    const late = rollBackLate();
    await engineSql(engine).exec(`CREATE TABLE "After" ("id" int)`);
    await late;
    expect(engine.isInTransaction()).toBe(false);
    expect((await engine.query(`SELECT count(*)::int AS n FROM "After"`)).rows).toEqual([{ n: 0 }]);
  });

  it("fails with a named error when the engine never leaves the transaction", async () => {
    await expect(engineSql(engine, 50).query("SELECT 1")).rejects.toThrow(
      /still inside a transaction after 50 ms/,
    );
    await engine.exec("ROLLBACK");
  });
});
