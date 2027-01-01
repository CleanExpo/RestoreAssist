/**
 * RA-9215: no delete may destroy an insurer's tax invoice. The real migration
 * runs on real Postgres (PGlite, in process), so this holds for any deleter,
 * including one written later that has never heard of this table.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SQL = readFileSync(
  join(process.cwd(), "prisma/migrations/20261217234500_insurer_issued_invoices/migration.sql"),
  "utf8",
);

let db: PGlite;
beforeEach(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE "User" ("id" TEXT PRIMARY KEY);
    CREATE TABLE "Client" (
      "id" TEXT PRIMARY KEY,
      "userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE
    );
    INSERT INTO "User" VALUES ('owner'), ('retention');
    INSERT INTO "Client" VALUES ('c1', 'owner'), ('c2', 'owner');
  `);
  await db.exec(SQL);
  // The same number from two insurers: both must survive the hand-over.
  await db.exec(`
    INSERT INTO "InsurerIssuedInvoice"
      ("id","userId","clientId","insurerName","rctiNumber","issueDate","subtotalExGST","gstAmount","totalIncGST","updatedAt")
    VALUES
      ('r1','owner','c1','Insurer One','N-1','2026-12-10',10000,1000,11000,now()),
      ('r2','owner','c2','Insurer Two','N-1','2026-12-10',20000,2000,22000,now());
  `);
}, 60_000);
afterEach(async () => {
  await db.close();
});

const rows = async () =>
  (await db.query(`SELECT "id","userId","clientId","insurerName" FROM "InsurerIssuedInvoice" ORDER BY "id"`)).rows;

describe("insurer invoices in the database", () => {
  it("stop a user being deleted while they still hold them", async () => {
    await expect(db.query(`DELETE FROM "User" WHERE "id" = 'owner'`)).rejects.toThrow(/InsurerIssuedInvoice/);
    expect(await rows()).toHaveLength(2);
  });

  it("survive closing the account once they are handed to the retention owner", async () => {
    await db.query(`UPDATE "InsurerIssuedInvoice" SET "userId" = 'retention' WHERE "userId" = 'owner'`);
    await db.query(`DELETE FROM "User" WHERE "id" = 'owner'`);
    expect(await rows()).toEqual([
      { id: "r1", userId: "retention", clientId: null, insurerName: "Insurer One" },
      { id: "r2", userId: "retention", clientId: null, insurerName: "Insurer Two" },
    ]);
  });

  it("outlive their client and still say who issued them", async () => {
    await db.query(`DELETE FROM "Client" WHERE "id" = 'c1'`);
    expect((await rows())[0]).toEqual({ id: "r1", userId: "owner", clientId: null, insurerName: "Insurer One" });
  });
});
