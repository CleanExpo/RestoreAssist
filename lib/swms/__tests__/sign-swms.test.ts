/**
 * RA-8798: the SWMS owner (lib/swms/sign-swms.ts). One signature per text,
 * a signed text is never edited in place, and the role rule is the attest
 * rule.
 */
import { describe, expect, it } from "vitest";
import {
  isSwmsOutOfDate,
  isSwmsSigned,
  loadSwmsSignature,
  parseSwmsContent,
  readSwmsRecord,
  roleMaySignSwms,
  saveSwmsDraft,
  signSwms,
  swmsRevision,
} from "../sign-swms";
import { fakeSwmsDb } from "./fake-swms-db";

type Tx = Parameters<typeof signSwms>[0];
const tx = (db: ReturnType<typeof fakeSwmsDb>) => db as unknown as Tx;

const TEXT_A = JSON.stringify({ v: "a" });
const TEXT_B = JSON.stringify({ v: "b" });
const save = (db: ReturnType<typeof fakeSwmsDb>, contentJson: string, replace?: string) =>
  saveSwmsDraft(tx(db), {
    inspectionId: "insp_1",
    contentJson,
    actorUserId: "user_1",
    replaceSignedRevision: replace,
  });
const sign = (
  db: ReturnType<typeof fakeSwmsDb>,
  userId: string,
  revision: string,
  current = TEXT_A,
) =>
  signSwms(tx(db), {
    inspectionId: "insp_1",
    userId,
    revision,
    currentContentJson: current,
    now: new Date("2026-12-01T03:00:00.000Z"),
  });

describe("isSwmsSigned", () => {
  it("is true only for a row that carries a signing time", () => {
    expect(isSwmsSigned({ signedAt: new Date() })).toBe(true);
    expect(isSwmsSigned({ signedAt: null })).toBe(false);
    expect(isSwmsSigned(null)).toBe(false);
    expect(isSwmsSigned(undefined)).toBe(false);
  });
});

describe("roleMaySignSwms follows the attest-stabilisation rule", () => {
  it("allows a technician, a manager and an admin", () => {
    expect(roleMaySignSwms("TECHNICIAN")).toBe(true);
    expect(roleMaySignSwms("MANAGER")).toBe(true);
    expect(roleMaySignSwms("ADMIN")).toBe(true);
  });
  it("refuses a junior technician, outside roles and a missing user", () => {
    expect(roleMaySignSwms("TECHNICIAN_JUNIOR")).toBe(false);
    expect(roleMaySignSwms("ACCOUNTING")).toBe(false);
    expect(roleMaySignSwms("CARRIER")).toBe(false);
    expect(roleMaySignSwms("EXTERNAL_LAWYER")).toBe(false);
    expect(roleMaySignSwms(null)).toBe(false);
  });
});

describe("swmsRevision", () => {
  it("names a text: same text same name, any change a new name", () => {
    expect(swmsRevision(TEXT_A)).toBe(swmsRevision(TEXT_A));
    expect(swmsRevision(TEXT_A)).not.toBe(swmsRevision(TEXT_B));
    expect(swmsRevision(TEXT_A)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("saveSwmsDraft", () => {
  it("creates the first SWMS unsigned", async () => {
    const db = fakeSwmsDb();
    expect(await save(db, TEXT_A)).toBe("created");
    expect(db.state.row).toMatchObject({
      contentJson: TEXT_A,
      signedAt: null,
      signedByUserId: null,
    });
  });

  it("writes nothing when the text is already saved", async () => {
    const db = fakeSwmsDb();
    await save(db, TEXT_A);
    expect(await save(db, TEXT_A)).toBe("unchanged");
    expect(db.state.writes).toBe(1);
  });

  it("updates an unsigned SWMS", async () => {
    const db = fakeSwmsDb();
    await save(db, TEXT_A);
    expect(await save(db, TEXT_B)).toBe("updated");
    expect(db.state.row?.contentJson).toBe(TEXT_B);
  });

  it("refuses to change a signed SWMS and leaves text and signature alone", async () => {
    const db = fakeSwmsDb();
    await save(db, TEXT_A);
    await sign(db, "user_1", swmsRevision(TEXT_A));
    const before = { ...db.state.row };
    expect(await save(db, TEXT_B)).toBe("signed");
    expect(db.state.row).toEqual(before);
    expect(db.state.audit).toEqual([]);
  });

  it("refuses a new revision that names a text other than the signed one", async () => {
    const db = fakeSwmsDb();
    await save(db, TEXT_A);
    await sign(db, "user_1", swmsRevision(TEXT_A));
    const before = { ...db.state.row };
    expect(await save(db, TEXT_B, swmsRevision("something else"))).toBe("stale");
    expect(db.state.row).toEqual(before);
  });

  it("a new revision replaces the text, clears the signature and keeps the old one in the audit log", async () => {
    const db = fakeSwmsDb();
    await save(db, TEXT_A);
    await sign(db, "user_1", swmsRevision(TEXT_A));
    expect(await save(db, TEXT_B, swmsRevision(TEXT_A))).toBe("replaced");
    expect(db.state.row).toMatchObject({
      contentJson: TEXT_B,
      signedAt: null,
      signedByUserId: null,
    });
    expect(db.state.audit).toHaveLength(1);
    expect(db.state.audit[0]).toMatchObject({
      inspectionId: "insp_1",
      entityType: "SwmsDraft",
      entityId: "swms_1",
      userId: "user_1",
    });
    expect(JSON.parse(String(db.state.audit[0].previousValue))).toEqual({
      revision: swmsRevision(TEXT_A),
      signedAt: "2026-12-01T03:00:00.000Z",
      signedByUserId: "user_1",
      contentJson: TEXT_A,
    });
  });

  it("keeps the signature when a new revision is asked for but the text is the same", async () => {
    const db = fakeSwmsDb();
    await save(db, TEXT_A);
    await sign(db, "user_1", swmsRevision(TEXT_A));
    expect(await save(db, TEXT_A, swmsRevision(TEXT_A))).toBe("unchanged");
    expect(isSwmsSigned(db.state.row)).toBe(true);
  });

  it("an update that lost a race with a signature changes nothing", async () => {
    const db = fakeSwmsDb();
    await save(db, TEXT_A);
    // Both read the unsigned row, then the signature lands first.
    const [signed, updated] = await Promise.all([
      sign(db, "user_1", swmsRevision(TEXT_A)),
      save(db, TEXT_B),
    ]);
    expect(signed).toBe("signed");
    expect(updated).toBe("stale");
    expect(db.state.row).toMatchObject({ contentJson: TEXT_A, signedByUserId: "user_1" });
  });

  it("reports a lost create race as stale instead of throwing", async () => {
    const db = fakeSwmsDb();
    const [first, second] = await Promise.all([save(db, TEXT_A), save(db, TEXT_B)]);
    expect([first, second].sort()).toEqual(["created", "stale"]);
    expect(db.state.row?.contentJson).toBe(TEXT_A);
  });
});

describe("signSwms", () => {
  it("refuses when the job has no SWMS", async () => {
    const db = fakeSwmsDb();
    expect(await sign(db, "user_1", swmsRevision(TEXT_A))).toBe("missing");
  });

  it("signs the text that was read and records who and when", async () => {
    const db = fakeSwmsDb();
    await save(db, TEXT_A);
    expect(await sign(db, "user_1", swmsRevision(TEXT_A))).toBe("signed");
    expect(db.state.row).toMatchObject({
      signedByUserId: "user_1",
      signedAt: new Date("2026-12-01T03:00:00.000Z"),
    });
    expect(await loadSwmsSignature(tx(db), "insp_1")).toEqual({
      id: "swms_1",
      signedAt: new Date("2026-12-01T03:00:00.000Z"),
    });
  });

  it("refuses a revision that is not the saved text", async () => {
    const db = fakeSwmsDb();
    await save(db, TEXT_A);
    expect(await sign(db, "user_1", swmsRevision(TEXT_B))).toBe("stale");
    expect(isSwmsSigned(db.state.row)).toBe(false);
  });

  it("refuses when the job's hazards no longer give the saved text", async () => {
    const db = fakeSwmsDb();
    await save(db, TEXT_A);
    expect(await sign(db, "user_1", swmsRevision(TEXT_A), TEXT_B)).toBe("out_of_date");
    expect(isSwmsSigned(db.state.row)).toBe(false);
  });

  it("a second signing changes nothing", async () => {
    const db = fakeSwmsDb();
    await save(db, TEXT_A);
    await sign(db, "user_1", swmsRevision(TEXT_A));
    const before = { ...db.state.row };
    expect(await sign(db, "user_2", swmsRevision(TEXT_A))).toBe("already_signed");
    expect(db.state.row).toEqual(before);
  });

  it("two people signing at the same moment leave one signature", async () => {
    const db = fakeSwmsDb();
    await save(db, TEXT_A);
    const writesBefore = db.state.writes;
    const outcomes = await Promise.all([
      sign(db, "user_1", swmsRevision(TEXT_A)),
      sign(db, "user_2", swmsRevision(TEXT_A)),
    ]);
    expect([...outcomes].sort()).toEqual(["already_signed", "signed"]);
    expect(db.state.writes - writesBefore).toBe(1);
    expect(db.state.row?.signedByUserId).toBe(
      outcomes[0] === "signed" ? "user_1" : "user_2",
    );
  });
});

describe("readSwmsRecord", () => {
  it("returns null for a job with no SWMS and the revision for one that has it", async () => {
    const db = fakeSwmsDb();
    expect(await readSwmsRecord(tx(db), "insp_1")).toBeNull();
    await save(db, TEXT_A);
    expect(await readSwmsRecord(tx(db), "insp_1")).toMatchObject({
      contentJson: TEXT_A,
      revision: swmsRevision(TEXT_A),
    });
    expect(await readSwmsRecord(tx(db), "another_job")).toBeNull();
  });
});

describe("parseSwmsContent", () => {
  const good = {
    inspectionId: "insp_1",
    hazards: [
      {
        category: "slip",
        description: "Wet floor",
        riskLevel: "MEDIUM",
        controls: ["Signs"],
        clauseRefs: ["S500 7.2"],
      },
    ],
    clauseRefs: ["S500 7.2"],
    stateWhsRefs: [],
    signatoriesRequired: ["Site Supervisor"],
  };

  it("reads what the generator writes", () => {
    expect(parseSwmsContent(JSON.stringify(good))).toEqual(good);
  });

  it("returns null for text that is not a SWMS, never throws", () => {
    expect(parseSwmsContent("not json")).toBeNull();
    expect(parseSwmsContent("null")).toBeNull();
    expect(parseSwmsContent(JSON.stringify({ title: "old", hazards: [{ type: "electrical" }] }))).toBeNull();
    expect(parseSwmsContent(JSON.stringify({ ...good, hazards: "none" }))).toBeNull();
    expect(
      parseSwmsContent(
        JSON.stringify({ ...good, hazards: [{ ...good.hazards[0], riskLevel: "EXTREME" }] }),
      ),
    ).toBeNull();
    expect(parseSwmsContent(JSON.stringify({ ...good, signatoriesRequired: [1] }))).toBeNull();
  });
});

describe("isSwmsOutOfDate", () => {
  const hazard = (category: string, controls = ["Isolate"]) => ({
    category,
    description: category,
    riskLevel: "HIGH",
    controls,
    clauseRefs: [`ref ${category}`],
  });
  const text = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      inspectionId: "insp_1",
      hazards: [hazard("slip"), hazard("electrical")],
      clauseRefs: ["ref slip", "ref electrical"],
      stateWhsRefs: ["QLD Act"],
      signatoriesRequired: ["Site Supervisor"],
      ...over,
    });
  const madeSafe = text({ hazards: [hazard("slip")], clauseRefs: ["ref slip"] });
  const signed = (contentJson = text()) => ({ contentJson, signedAt: new Date() });
  const unsigned = { contentJson: text(), signedAt: null };

  it("the same text is current, signed or not", () => {
    expect(isSwmsOutOfDate(signed(), text())).toBe(false);
    expect(isSwmsOutOfDate(unsigned, text())).toBe(false);
  });

  it("an unsigned SWMS is out of date on any difference", () => {
    expect(isSwmsOutOfDate(unsigned, madeSafe)).toBe(true);
  });

  it("a signed SWMS stays current when the job only has fewer of its hazards", () => {
    expect(isSwmsOutOfDate(signed(), madeSafe)).toBe(false);
    expect(isSwmsOutOfDate(signed(), text({ stateWhsRefs: [] }))).toBe(false);
  });

  it.each([
    ["a new hazard", { hazards: [hazard("slip"), hazard("gas")] }],
    ["a changed control", { hazards: [hazard("slip", ["Something else"])] }],
    ["a new clause", { clauseRefs: ["ref new"] }],
    ["a new law reference", { stateWhsRefs: ["NSW Act"] }],
    ["a new signatory", { signatoriesRequired: ["Safety Officer"] }],
    ["another job", { inspectionId: "insp_2" }],
  ])("a signed SWMS is out of date with %s", (_name, over) => {
    expect(isSwmsOutOfDate(signed(), text(over))).toBe(true);
  });

  it("signed text that cannot be read is out of date", () => {
    expect(isSwmsOutOfDate(signed(JSON.stringify({ title: "old" })), text())).toBe(true);
    expect(isSwmsOutOfDate(signed(), "not json")).toBe(true);
  });
});
