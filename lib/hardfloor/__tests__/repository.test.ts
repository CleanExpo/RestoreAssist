import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({
  prisma: { hardFloorRecord: { findFirst: vi.fn(), findMany: vi.fn() } },
}));

import { prisma } from "@/lib/prisma";
import {
  getHardFloorRecord,
  listHardFloorRecordsForClient,
  MAX_RECORDS_PER_CLIENT,
  MAX_VISITS_READ,
  nextStep,
  toDomainRecord,
  type StoredRecordRow,
} from "@/lib/hardfloor";

const row = (over: Partial<StoredRecordRow> = {}): StoredRecordRow => ({
  id: "hf_1",
  clientId: "client_1",
  siteLabel: "Main office",
  traffic: "high",
  visits: [
    { visitNumber: 2, startedAt: new Date("2026-12-01T00:00:00Z"), completedSteps: ["intake"], captures: { client: "c" } },
    {
      visitNumber: 1,
      startedAt: new Date("2026-06-01T00:00:00Z"),
      completedSteps: ["intake", "inspect", "test", "report", "scope", "estimate", "quote", "job", "handover", "maintain"],
      captures: {},
    },
  ],
  ...over,
});

describe("toDomainRecord", () => {
  it("orders visits and lets the walkthrough continue on stored data", () => {
    const record = toDomainRecord(row());
    expect(record.visits.map((v) => v.visitNumber)).toEqual([1, 2]);
    expect(record.visits[0].startedAt).toBe("2026-06-01T00:00:00.000Z");
    expect(nextStep(record)?.id).toBe("inspect");
  });

  it("refuses a step id the walkthrough could not have written", () => {
    expect(() =>
      toDomainRecord(row({ visits: [{ visitNumber: 1, startedAt: new Date(), completedSteps: ["intake", "teleport"], captures: {} }] })),
    ).toThrow(/unknown step teleport/);
  });

  it("refuses a gap in visit numbers rather than hiding a lost visit", () => {
    expect(() =>
      toDomainRecord(row({ visits: [{ visitNumber: 2, startedAt: new Date(), completedSteps: [], captures: {} }] })),
    ).toThrow(/visit 1 is missing/);
  });

  it("refuses unknown traffic and non-object captures", () => {
    expect(() => toDomainRecord(row({ traffic: "extreme" }))).toThrow(/unknown traffic/);
    expect(() =>
      toDomainRecord(row({ visits: [{ visitNumber: 1, startedAt: new Date(), completedSteps: [], captures: [] }] })),
    ).toThrow(/captures are not an object/);
  });
});

describe("database reads", () => {
  beforeEach(() => {
    vi.mocked(prisma.hardFloorRecord.findFirst).mockReset();
    vi.mocked(prisma.hardFloorRecord.findMany).mockReset();
  });

  it("scopes a record read to the caller's workspace and bounds the visits", async () => {
    vi.mocked(prisma.hardFloorRecord.findFirst).mockResolvedValue(null as never);
    expect(await getHardFloorRecord("ws_1", "hf_other")).toBeNull();
    const args = vi.mocked(prisma.hardFloorRecord.findFirst).mock.calls[0][0] as {
      where: Record<string, unknown>;
      select: { visits: { take: number } };
    };
    expect(args.where).toEqual({ id: "hf_other", workspaceId: "ws_1" });
    expect(args.select.visits.take).toBe(MAX_VISITS_READ);
  });

  it("lists a client's records in the workspace only, bounded", async () => {
    vi.mocked(prisma.hardFloorRecord.findMany).mockResolvedValue([row()] as never);
    const records = await listHardFloorRecordsForClient("ws_1", "client_1");
    expect(records[0].id).toBe("hf_1");
    const args = vi.mocked(prisma.hardFloorRecord.findMany).mock.calls[0][0] as {
      where: Record<string, unknown>;
      take: number;
    };
    expect(args.where).toEqual({ workspaceId: "ws_1", clientId: "client_1" });
    expect(args.take).toBe(MAX_RECORDS_PER_CLIENT);
  });
});
