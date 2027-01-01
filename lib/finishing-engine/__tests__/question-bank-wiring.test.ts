import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import {
  ROOM_WALK_QUESTIONS,
  bankQuestion,
} from "@/lib/finishing-engine/question-bank";
import { toTrainingRow } from "@/lib/finishing-engine/training-row";
import {
  ROOM_GAP_QUESTION_IDS,
  gapsForRoom,
  type RoomGapField,
} from "@/lib/live-teacher/tools/check-room-gaps";

const ALL_FIELDS: RoomGapField[] = [
  "moistureReading",
  "readingUnit",
  "readingMeter",
  "flooringMaterial",
  "roomArea",
  "waterCategory",
];

const base = {
  questionId: "ROO-02",
  inspectionId: "clinsp0001",
  roomId: "clroom0001",
  answer: "no",
  technicianId: "cluser0001",
  consent: "internal-test-job",
  labelledAt: new Date("2026-12-17T11:00:00Z"),
};

describe("one brain: every room-walk gap is a bank question", () => {
  it("maps every gap field to a question that exists in the bank", () => {
    for (const field of ALL_FIELDS) {
      const id = ROOM_GAP_QUESTION_IDS[field];
      expect(bankQuestion(id), `${field} -> ${id}`).toBeDefined();
    }
  });

  it("stamps the bank id on every gap Margot speaks", () => {
    const gaps = gapsForRoom({
      id: "r1",
      name: "Bedroom 1",
      floorNumber: 0,
      areaM2: null,
      materialSlug: null,
      waterCategory: null,
      readings: [{ unit: null, deviceVendor: null, deviceModel: null }],
    });
    expect(gaps.length).toBeGreaterThan(0);
    for (const gap of gaps) {
      expect(gap.questionId).toBe(ROOM_GAP_QUESTION_IDS[gap.field]);
    }
  });

  it("keeps bank ids unique", () => {
    const ids = ROOM_WALK_QUESTIONS.map((q) => q.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("training row: no personal data, nothing written", () => {
  it("builds a redacted, local-only row from ids and an option answer", () => {
    const result = toTrainingRow(base);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.row.pii_redacted).toBe(true);
    expect(result.row.storage).toBe("local");
    expect(result.row.verdict.answer).toBe("no");
    // Raw app ids never appear in the row; only their hashes do.
    const json = JSON.stringify(result.row);
    for (const raw of [base.inspectionId, base.roomId, base.technicianId]) {
      expect(json).not.toContain(raw);
    }
  });

  it("refuses a free-text answer and never stores it", () => {
    const result = toTrainingRow({
      ...base,
      answer: "Carpet in Jane Citizen's bedroom at 1 Example St",
    });
    expect(result.ok).toBe(false);
  });

  it("refuses a name or address smuggled into an id field", () => {
    expect(
      toTrainingRow({ ...base, inspectionId: "1 Example St Sampletown" }).ok,
    ).toBe(false);
    expect(
      toTrainingRow({ ...base, technicianId: "jane@example.com" }).ok,
    ).toBe(false);
    expect(toTrainingRow({ ...base, roomId: "Jane Citizen" }).ok).toBe(false);
  });

  it("refuses an unknown question and a missing consent basis", () => {
    expect(toTrainingRow({ ...base, questionId: "ZZZ-99" }).ok).toBe(false);
    expect(toTrainingRow({ ...base, consent: "  " }).ok).toBe(false);
  });

  it("keeps every row of one job in the same split", () => {
    const a = toTrainingRow({ ...base, questionId: "ROO-01" });
    const b = toTrainingRow({
      ...base,
      questionId: "ROO-04",
      roomId: "clroom0002",
    });
    expect(a.ok && b.ok).toBe(true);
    if (a.ok && b.ok)
      expect(a.row.provenance.split).toBe(b.row.provenance.split);
  });
});
