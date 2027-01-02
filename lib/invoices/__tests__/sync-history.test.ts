/** Real Postgres (PGlite, in process), because these are questions in SQL. */
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const holder = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("@/lib/prisma", () => ({
  get prisma() {
    return holder.client;
  },
}));

import { idThere, noteStoppedTry, triedSince } from "@/lib/invoices/sync-history";

let engine: PGlite;
let server: PGLiteSocketServer;
let pool: Pool;
let db: PrismaClient;

beforeAll(async () => {
  engine = new PGlite();
  await engine.exec(`CREATE TABLE "InvoiceAuditLog" (
    "id" text PRIMARY KEY, "invoiceId" text, "userId" text, "action" text, "description" text,
    "oldValue" text, "newValue" text, "metadata" jsonb, "ipAddress" text, "userAgent" text,
    "createdAt" timestamp(3) DEFAULT CURRENT_TIMESTAMP);`);
  server = new PGLiteSocketServer({ db: engine, port: 0, host: "127.0.0.1" });
  await server.start();
  const [host, port] = server.getServerConn().split(":");
  pool = new Pool({ host, port: Number(port), user: "postgres", database: "postgres", max: 1 });
  db = new PrismaClient({ adapter: new PrismaPg(pool) });
  holder.client = db;
}, 60_000);
afterAll(async () => {
  await db.$disconnect();
  await pool.end().catch(() => undefined);
  await server.stop();
  await engine.close();
});

let minute = 0;
const at = (n: number) => new Date(Date.UTC(2027, 0, 1, 0, n));
async function entry(action: string, metadata: object, invoiceId = "inv-1") {
  minute += 1;
  await db.invoiceAuditLog.create({
    data: { id: `log-${minute}`, invoiceId, action, description: "", metadata, createdAt: at(minute) },
  });
}
beforeEach(async () => {
  minute = 0;
  await db.$executeRawUnsafe('DELETE FROM "InvoiceAuditLog"');
});
const invoice = (externalInvoiceId: string | null = null, externalSyncProvider: string | null = null) => ({
  id: "inv-1", externalInvoiceId, externalSyncProvider,
});

describe("which invoice it is there", () => {
  it("is the one it is linked to, unless that is another company's", async () => {
    expect(await idThere("XERO", "org-1", invoice("x-1", "XERO"))).toBe("x-1");
    await entry("sync_completed", { provider: "xero", company: "org-1", externalInvoiceId: "x-1" });
    expect(await idThere("XERO", "org-1", invoice("x-1", "XERO"))).toBe("x-1");
    expect(await idThere("XERO", "org-2", invoice("x-1", "XERO"))).toBeNull();
  });

  it("goes back to the one in this company, past any number of later tries and however the system is written", async () => {
    await entry("sync_completed", { provider: "Xero", externalInvoiceId: "x-1" });
    await entry("sync_completed", { provider: "myob", company: "m", externalInvoiceId: "m-1" });
    for (let n = 0; n < 120; n++) await entry("sync_failed", { provider: "xero", company: "org-1", error: "no" });
    expect(await idThere("XERO", "org-1", invoice("m-1", "MYOB"))).toBe("x-1");
  });

  it("does not take a QuickBooks number that doesn't say whose it is", async () => {
    await entry("sync_completed", { provider: "quickbooks", externalInvoiceId: "9" });
    expect(await idThere("QUICKBOOKS", "realm-2", invoice("m-1", "MYOB"))).toBeNull();
  });

  it("is not another invoice's", async () => {
    await entry("sync_completed", { provider: "xero", externalInvoiceId: "x-9" }, "inv-2");
    expect(await idThere("XERO", "org-1", invoice())).toBeNull();
  });
});

describe("whether a try before may have made one", () => {
  const unknown = (n: number, company = "org-1", provider = "xero") =>
    entry("sync_failed", { provider, company, unknownSince: at(n).toISOString() });

  it("gives the first of them, and nothing for one that was plainly refused", async () => {
    await entry("sync_failed", { provider: "xero", company: "org-1", error: "refused" });
    expect(await triedSince("XERO", "org-1", "inv-1")).toBeNull();
    await unknown(5);
    await unknown(9);
    await entry("sync_failed", { provider: "xero", company: "org-1", error: "refused" });
    expect(await triedSince("XERO", "org-1", "inv-1")).toEqual(at(5));
  });

  it("is over once one has finished, and is not another system's or company's", async () => {
    await unknown(1, "org-2");
    await unknown(1, "org-1", "myob");
    expect(await triedSince("XERO", "org-1", "inv-1")).toBeNull();
    await unknown(1);
    await entry("sync_completed", { provider: "xero", company: "org-1", externalInvoiceId: "x-1" });
    expect(await triedSince("XERO", "org-1", "inv-1")).toBeNull();
  });

  it("counts one that stopped without an end, once", async () => {
    await entry("sync_initiated", { provider: "xero", company: "org-1" });
    await noteStoppedTry("inv-1", "user-1");
    await noteStoppedTry("inv-1", "user-1");
    expect(await triedSince("XERO", "org-1", "inv-1")).toEqual(at(1));
    expect(await db.invoiceAuditLog.count({ where: { action: "sync_failed" } })).toBe(1);
  });
});
