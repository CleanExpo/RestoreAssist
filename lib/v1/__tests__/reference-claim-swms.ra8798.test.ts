/**
 * RA-8798: the V1 reference claim gets its signed SWMS from the SWMS owner,
 * so the table has one writer and the seeded row is one the screen can show.
 */
import { describe, expect, it, vi } from "vitest";
import { fakeSwmsDb } from "@/lib/swms/__tests__/fake-swms-db";
import { isSwmsSigned, parseSwmsContent } from "@/lib/swms/sign-swms";
import { seedReferenceSwms } from "../reference-claim-exit-spine";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

function seedTx(junior = false) {
  const db = fakeSwmsDb();
  const tx = {
    swmsDraft: db.swmsDraft,
    auditLog: db.auditLog,
    user: {
      findUnique: async () => ({ role: "USER", isJuniorTechnician: junior }),
    },
    inspection: {
      findUnique: async () => ({
        id: "insp_1",
        propertyPostcode: "4000",
        propertyCountry: "AU",
        propertyYearBuilt: 2015,
        makeSafeActions: [],
        affectedAreas: [],
        whsIncidents: [],
      }),
    },
    $queryRaw: async () => [],
  };
  return { db, tx: tx as never };
}

describe("seedReferenceSwms", () => {
  it("saves and signs the job's SWMS, once, however often it runs", async () => {
    const { db, tx } = seedTx();
    await seedReferenceSwms(tx, "insp_1", "owner_1");
    const first = { ...db.state.row };
    expect(isSwmsSigned(db.state.row)).toBe(true);
    expect(db.state.row?.signedByUserId).toBe("owner_1");
    expect(parseSwmsContent(String(db.state.row?.contentJson))).not.toBeNull();
    await seedReferenceSwms(tx, "insp_1", "owner_1");
    expect(db.state.row).toEqual(first);
  });

  it("fails loudly when the signing is refused", async () => {
    const { tx } = seedTx(true);
    await expect(seedReferenceSwms(tx, "insp_1", "owner_1")).rejects.toThrow(
      /role_refused/,
    );
  });
});
