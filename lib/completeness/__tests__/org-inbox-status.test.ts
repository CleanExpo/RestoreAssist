import { beforeEach, describe, expect, it, vi } from "vitest";

import { listCompletenessInboxForOwner } from "../org-inbox";
import {
  USERS,
  fakePrisma,
  seed,
} from "@/lib/auth/__tests__/helpers/fake-tenant-db";

vi.mock("@/lib/auth/own-records", () =>
  import("@/lib/auth/__tests__/helpers/own-records-current-member"),
);

const STATUSES = [
  "DRAFT",
  "IN_BILLING",
  "COMPLETED",
  "REJECTED",
  "CLOSED",
  "ARCHIVED",
];

beforeEach(() => {
  seed({
    user: USERS,
    inspection: STATUSES.map((status) => ({
      id: status,
      userId: "admin-a",
      status,
      propertyAddress: "1 Test St",
      inspectionNumber: status,
      clientId: null,
      createdAt: new Date(2026, 8, 1),
      updatedAt: new Date(2026, 9, 1),
      moistureReadings: [{ isBaseline: true, isMonitoringPoint: true }],
      _count: { photos: 0 },
    })),
  });
});

describe("completeness inbox status list (RA-8146)", () => {
  it("leaves out finished and rejected jobs, using the one active definition", async () => {
    const { rows } = await listCompletenessInboxForOwner(fakePrisma as never, {
      userId: "admin-a",
      organizationId: "org-a",
    });
    expect(rows.map((r) => r.status).sort()).toEqual(["DRAFT", "IN_BILLING"]);
  });
});

describe("what the inbox says it checked (RA-9200)", () => {
  const inbox = (limit?: number) =>
    listCompletenessInboxForOwner(
      fakePrisma as never,
      { userId: "admin-a", organizationId: "org-a" },
      { limit },
    );

  it("counts every active job, not only the ones it read", async () => {
    expect(await inbox()).toMatchObject({
      checked: 2,
      totalActive: 2,
      skipped: 0,
    });
    expect(await inbox(1)).toMatchObject({
      checked: 1,
      totalActive: 2,
      skipped: 0,
    });
  });

  it("counts a job it could not judge as skipped and logs only its id", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    seed({
      user: USERS,
      inspection: ["ok", "broken"].map((id) => ({
        id,
        userId: "admin-a",
        status: "DRAFT",
        propertyAddress: "1 Test St",
        inspectionNumber: id,
        clientId: null,
        createdAt: new Date(2026, 8, 1),
        updatedAt: new Date(2026, 9, 1),
        moistureReadings: id === "ok" ? [] : null,
        _count: { photos: 0 },
      })),
    });
    const result = await inbox();
    expect(result.rows.map((r) => r.inspectionId)).toEqual(["ok"]);
    expect(result).toMatchObject({ checked: 1, totalActive: 2, skipped: 1 });
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls)).toContain("broken");
    expect(JSON.stringify(log.mock.calls)).not.toContain("1 Test St");
    log.mockRestore();
  });
});
