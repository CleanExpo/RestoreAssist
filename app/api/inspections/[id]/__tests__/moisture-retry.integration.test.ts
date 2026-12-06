/**
 * RA-8940 — a retried moisture save records exactly one reading.
 *
 * The moisture route used to write the reading and then its audit row as two
 * separate writes. When the audit write failed the route returned 5xx,
 * withIdempotency cleared the key, and the client's retry with the same
 * Idempotency-Key wrote a second reading into the drying trend (the RA-1266
 * failure idempotency was added to stop).
 *
 * The fault is injected in Postgres, not by spying on the Prisma client: a
 * spy on `prisma.auditLog.create` never fires once the write moves inside a
 * transaction (`tx.auditLog.create`), so the test would pass because the fault
 * vanished. A trigger fires on every path. It raises on the first matching
 * insert only, counted by a sequence (sequences are not rolled back), and the
 * test asserts the trigger ran, so a fault that never fired cannot read as a
 * pass.
 *
 * Runs only when DATABASE_URL is set (`npm run test:db`). Session is mocked;
 * Prisma is real.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/pulse/notify-client-change", () => ({
  notifyClientDryingChange: vi.fn(),
}));

import { prisma } from "@/lib/prisma";
import { POST as postMoisture } from "../moisture/route";

const S = `ra8940-${Date.now().toString(36)}`;
const ids = { user: "", org: "", inspectionId: "", workspace: "" };

const ctx = () => ({ params: Promise.resolve({ id: ids.inspectionId }) });

function moistureReq(location: string, key?: string, mutationId?: string) {
  return new NextRequest(
    `http://localhost/api/inspections/${ids.inspectionId}/moisture`,
    {
      method: "POST",
      body: JSON.stringify({
        location,
        surfaceType: "Drywall",
        moistureLevel: 18,
        depth: "Surface",
      }),
      headers: {
        "content-type": "application/json",
        ...(key ? { "Idempotency-Key": key } : {}),
        ...(mutationId ? { "X-RestoreAssist-Mutation-Id": mutationId } : {}),
      },
    },
  );
}

const countReadings = (location: string) =>
  prisma.moistureReading.count({
    where: { inspectionId: ids.inspectionId, location },
  });

describe.skipIf(!process.env.DATABASE_URL)(
  "RA-8940: a retried moisture save records exactly one reading",
  () => {
    beforeAll(async () => {
      const user = await prisma.user.create({
        data: { email: `${S}@test.local`, role: "ADMIN", subscriptionStatus: "TRIAL" },
      });
      const org = await prisma.organization.create({
        data: { name: `${S} org`, ownerId: user.id, country: "AU" },
      });
      await prisma.user.update({ where: { id: user.id }, data: { organizationId: org.id } });
      const inspection = await prisma.inspection.create({
        data: {
          inspectionNumber: `${S}-insp`,
          propertyAddress: "1 Retry St",
          propertyPostcode: "4000",
          userId: user.id,
          claimType: "WATER",
        },
      });
      Object.assign(ids, { user: user.id, org: org.id, inspectionId: inspection.id });
      getServerSession.mockResolvedValue({ user: { id: user.id } });
    });

    afterAll(async () => {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ra8940_audit_fault ON "AuditLog"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ra8940_audit_fault()`);
      await prisma.$executeRawUnsafe(`DROP SEQUENCE IF EXISTS ra8940_audit_fault_seq`);
      if (ids.inspectionId) {
        await prisma.moistureReading.deleteMany({ where: { inspectionId: ids.inspectionId } });
        await prisma.auditLog.deleteMany({ where: { inspectionId: ids.inspectionId } });
        await prisma.inspection.deleteMany({ where: { id: ids.inspectionId } });
      }
      if (ids.user) {
        await prisma.idempotencyRecord.deleteMany({ where: { scope: ids.user } });
        await prisma.rateLimitHit.deleteMany({ where: { key: { contains: ids.user } } });
        await prisma.user.update({ where: { id: ids.user }, data: { organizationId: null } });
      }
      if (ids.workspace) await prisma.workspace.deleteMany({ where: { id: ids.workspace } });
      if (ids.org) await prisma.organization.deleteMany({ where: { id: ids.org } });
      if (ids.user) await prisma.user.deleteMany({ where: { id: ids.user } });
    });

    it("audit insert fails once, retry with the same key: exactly one reading", async () => {
      // The inspection id is a cuid this test created, so it is safe to inline.
      await prisma.$executeRawUnsafe(`CREATE SEQUENCE ra8940_audit_fault_seq`);
      await prisma.$executeRawUnsafe(`
        CREATE FUNCTION ra8940_audit_fault() RETURNS trigger AS $$
        BEGIN
          IF nextval('ra8940_audit_fault_seq') = 1 THEN
            RAISE EXCEPTION 'ra8940 injected audit failure';
          END IF;
          RETURN NEW;
        END $$ LANGUAGE plpgsql`);
      await prisma.$executeRawUnsafe(`
        CREATE TRIGGER ra8940_audit_fault BEFORE INSERT ON "AuditLog"
        FOR EACH ROW
        WHEN (NEW."inspectionId" = '${ids.inspectionId}' AND NEW."entityType" = 'MoistureReading')
        EXECUTE FUNCTION ra8940_audit_fault()`);

      const key = `${S}-retry`;
      const first = await postMoisture(moistureReq("Retry wall", key), ctx());
      expect(first.status, await first.clone().text()).toBeGreaterThanOrEqual(500);

      const retry = await postMoisture(moistureReq("Retry wall", key), ctx());
      expect(retry.status, await retry.clone().text()).toBe(201);

      // Positive control: the trigger ran for both attempts, and the first
      // one is the one that raised.
      const [{ last_value }] = await prisma.$queryRawUnsafe<Array<{ last_value: bigint }>>(
        `SELECT last_value FROM ra8940_audit_fault_seq`,
      );
      expect(Number(last_value)).toBe(2);

      expect(await countReadings("Retry wall")).toBe(1);
      expect(
        await prisma.auditLog.count({
          where: { inspectionId: ids.inspectionId, entityType: "MoistureReading" },
        }),
      ).toBe(1);
    });

    it("a sync client's retry (key and mutation id) leaves one reading and a COMPLETE ledger row", async () => {
      // A real offline client sends the mutation id with the key, which
      // turns on the sync ledger. The first attempt's 5xx marks the ledger row
      // FAILED; the retry must still save once and mark it COMPLETE.
      const ws = await prisma.workspace.create({
        data: { name: `${S} ws`, slug: `${S}-ws`, ownerId: ids.user, status: "READY" },
      });
      ids.workspace = ws.id;
      // Arm the one-shot fault again (the trigger raises when nextval = 1).
      await prisma.$executeRawUnsafe(`ALTER SEQUENCE ra8940_audit_fault_seq RESTART WITH 1`);

      const key = `${S}-sync-key`;
      const mutationId = `${S}-sync-mut`;
      const first = await postMoisture(moistureReq("Sync wall", key, mutationId), ctx());
      expect(first.status, await first.clone().text()).toBeGreaterThanOrEqual(500);

      const retry = await postMoisture(moistureReq("Sync wall", key, mutationId), ctx());
      expect(retry.status, await retry.clone().text()).toBe(201);

      const [{ last_value }] = await prisma.$queryRawUnsafe<Array<{ last_value: bigint }>>(
        `SELECT last_value FROM ra8940_audit_fault_seq`,
      );
      expect(Number(last_value)).toBe(2);
      expect(await countReadings("Sync wall")).toBe(1);

      const ledger = await prisma.clientMutation.findUnique({
        where: { workspaceId_mutationId: { workspaceId: ws.id, mutationId } },
      });
      expect(ledger?.status).toBe("COMPLETE");
      expect(ledger?.responseStatus).toBe(201);
    });

    it("a replay of a saved reading returns 201 and writes nothing new", async () => {
      const key = `${S}-replay`;
      const saved = await postMoisture(moistureReq("Replay wall", key), ctx());
      expect(saved.status, await saved.clone().text()).toBe(201);
      const savedBody = await saved.json();

      const replay = await postMoisture(moistureReq("Replay wall", key), ctx());
      expect(replay.status).toBe(201);
      expect((await replay.json()).moistureReading.id).toBe(savedBody.moistureReading.id);
      expect(await countReadings("Replay wall")).toBe(1);
    });

    it("a save without a key still records the reading and its audit row", async () => {
      const res = await postMoisture(moistureReq("Keyless wall"), ctx());
      expect(res.status, await res.clone().text()).toBe(201);
      const body = await res.json();
      expect(await countReadings("Keyless wall")).toBe(1);
      expect(
        await prisma.auditLog.count({ where: { entityId: body.moistureReading.id } }),
      ).toBe(1);
    });
  },
);
