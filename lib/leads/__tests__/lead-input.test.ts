/**
 * RA-8011 Slice A: the lead body parser.
 *
 * The parser is the only thing between a request body and the Lead table, so
 * every output is compared whole (toStrictEqual): a key that slips through is
 * a failure, not a passing extra.
 *
 * Seen failing first (each planted fault turned this suite red):
 *   - the allow-list replaced by a pass-through of the body;
 *   - the LOST-needs-a-reason rule removed;
 *   - the WON-needs-a-job rule removed;
 *   - any string accepted as a stage.
 */
import { describe, expect, it } from "vitest";
import { parseLeadCreate, parseLeadUpdate } from "@/lib/leads/lead-input";

const SECRET = "Mrs Example, 0400 000 000";

describe("parseLeadCreate", () => {
  it("returns exactly the four fields a new lead may carry, trimmed", () => {
    expect(
      parseLeadCreate({
        clientId: " client-1 ",
        source: "INSURER_WORK_ORDER",
        summary: "  Burst pipe, kitchen  ",
        notes: "  Call after 3pm ",
      }),
    ).toStrictEqual({
      ok: true,
      data: {
        clientId: "client-1",
        source: "INSURER_WORK_ORDER",
        summary: "Burst pipe, kitchen",
        notes: "Call after 3pm",
      },
    });
  });

  it("stores empty notes as no notes", () => {
    expect(
      parseLeadCreate({ clientId: "c", source: "PHONE", summary: "Leak", notes: "   " }),
    ).toStrictEqual({
      ok: true,
      data: { clientId: "c", source: "PHONE", summary: "Leak", notes: null },
    });
  });

  it.each([
    "createdByUserId",
    "stage",
    "inspectionId",
    "lostReason",
    "stageChangedAt",
    "id",
    "createdAt",
    "updatedAt",
    "userId",
    "workspaceId",
  ])("refuses a body carrying %s", (key) => {
    expect(
      parseLeadCreate({ clientId: "c", source: "WEB", summary: "Leak", [key]: "x" }),
    ).toStrictEqual({ ok: false, fields: { [key]: "This field cannot be set here." } });
  });

  it("refuses an unknown key without repeating its name", () => {
    expect(
      parseLeadCreate({ clientId: "c", source: "WEB", summary: "Leak", [SECRET]: "x" }),
    ).toStrictEqual({
      ok: false,
      fields: { body: "The lead has fields this form does not take." },
    });
  });

  it("names every missing or bad field at once", () => {
    expect(parseLeadCreate({ source: "FAX", summary: " " })).toStrictEqual({
      ok: false,
      fields: {
        clientId: "Choose a client.",
        source: "Choose where the lead came from.",
        summary: "Enter a summary of up to 500 characters.",
      },
    });
  });

  it("refuses a summary over 500 characters and notes over 5000", () => {
    expect(
      parseLeadCreate({
        clientId: "c",
        source: "WEB",
        summary: "x".repeat(501),
        notes: "x".repeat(5001),
      }),
    ).toStrictEqual({
      ok: false,
      fields: {
        summary: "Enter a summary of up to 500 characters.",
        notes: "Notes can be up to 5000 characters.",
      },
    });
  });

  it.each([null, undefined, "text", 42, ["a"]])("refuses a body that is not an object: %j", (body) => {
    expect(parseLeadCreate(body)).toStrictEqual({
      ok: false,
      fields: { body: "Send the lead as a JSON object." },
    });
  });

  it("never echoes an input value in an error", () => {
    const result = parseLeadCreate({ clientId: 7, source: SECRET, summary: SECRET.repeat(50), [SECRET]: SECRET });
    expect(result.ok).toBe(false);
    const text = JSON.stringify(result);
    expect(text).not.toContain("0400 000 000");
  });
});

describe("a NUL character, which Postgres text cannot store", () => {
  const NUL = JSON.parse('"A\\u0000B"') as string;

  it.each([
    ["clientId", { clientId: NUL, source: "WEB", summary: "Leak" }, "Choose a client."],
    ["summary", { clientId: "c", source: "WEB", summary: NUL }, "Enter a summary of up to 500 characters."],
    ["notes", { clientId: "c", source: "WEB", summary: "Leak", notes: NUL }, "Notes can be up to 5000 characters."],
  ] as const)("is refused in %s on create", (field, body, message) => {
    expect(parseLeadCreate(body)).toStrictEqual({ ok: false, fields: { [field]: message } });
  });

  it.each([
    ["lostReason", { stage: "LOST", lostReason: NUL }, "Say why the lead was lost, in up to 500 characters."],
    ["inspectionId", { stage: "WON", inspectionId: NUL }, "Choose the job this lead became."],
    ["summary", { summary: NUL }, "Enter a summary of up to 500 characters."],
  ] as const)("is refused in %s on update", (field, body, message) => {
    expect(parseLeadUpdate(body)).toStrictEqual({ ok: false, fields: { [field]: message } });
  });
});

describe("parseLeadUpdate", () => {
  it("moves a lead to another open stage and clears any reason and job", () => {
    expect(parseLeadUpdate({ stage: "CONTACTED" })).toStrictEqual({
      ok: true,
      data: { stage: "CONTACTED", lostReason: null, inspectionId: null },
    });
  });

  it("marks a lead LOST with its reason and clears the job", () => {
    expect(parseLeadUpdate({ stage: "LOST", lostReason: " Went with another firm " })).toStrictEqual({
      ok: true,
      data: { stage: "LOST", lostReason: "Went with another firm", inspectionId: null },
    });
  });

  it("refuses LOST with no reason", () => {
    expect(parseLeadUpdate({ stage: "LOST" })).toStrictEqual({
      ok: false,
      fields: { lostReason: "Say why the lead was lost, in up to 500 characters." },
    });
  });

  it("marks a lead WON with its job and clears the reason", () => {
    expect(parseLeadUpdate({ stage: "WON", inspectionId: " job-1 " })).toStrictEqual({
      ok: true,
      data: { stage: "WON", inspectionId: "job-1", lostReason: null },
    });
  });

  it("refuses WON with no job", () => {
    expect(parseLeadUpdate({ stage: "WON" })).toStrictEqual({
      ok: false,
      fields: { inspectionId: "Choose the job this lead became." },
    });
  });

  it.each([
    [{ lostReason: "Too dear" }, "lostReason", "Only a lead being marked LOST takes a reason."],
    [{ stage: "QUOTED", lostReason: "Too dear" }, "lostReason", "Only a lead being marked LOST takes a reason."],
    [{ inspectionId: "job-1" }, "inspectionId", "Only a lead being marked WON takes a job."],
    [{ stage: "LOST", lostReason: "x", inspectionId: "job-1" }, "inspectionId", "Only a lead being marked WON takes a job."],
  ] as const)("refuses %j", (body, field, message) => {
    expect(parseLeadUpdate(body)).toStrictEqual({ ok: false, fields: { [field]: message } });
  });

  it.each(["MAYBE", "won", "", 3])("refuses %j as a stage", (stage) => {
    expect(parseLeadUpdate({ stage })).toStrictEqual({
      ok: false,
      fields: { stage: "Choose a pipeline stage." },
    });
  });

  it("changes the summary, source and notes without touching the stage", () => {
    expect(parseLeadUpdate({ summary: " New summary ", source: "REFERRAL", notes: "" })).toStrictEqual({
      ok: true,
      data: { summary: "New summary", source: "REFERRAL", notes: null },
    });
  });

  it("refuses an unknown key without repeating its name", () => {
    expect(parseLeadUpdate({ summary: "Leak", other: "x" })).toStrictEqual({
      ok: false,
      fields: { body: "The lead has fields this form does not take." },
    });
  });

  it.each(["clientId", "createdByUserId", "stageChangedAt", "id", "createdAt", "updatedAt"])(
    "refuses a body carrying %s",
    (key) => {
      expect(parseLeadUpdate({ summary: "Leak", [key]: "x" })).toStrictEqual({
        ok: false,
        fields: { [key]: "This field cannot be set here." },
      });
    },
  );

  it("refuses an empty change", () => {
    expect(parseLeadUpdate({})).toStrictEqual({
      ok: false,
      fields: { body: "Nothing to change." },
    });
  });

  it("never echoes an input value in an error", () => {
    const text = JSON.stringify(parseLeadUpdate({ stage: SECRET, lostReason: SECRET.repeat(30) }));
    expect(text).not.toContain("0400 000 000");
  });
});

describe("parseLeadUpdate is true of its own output (RA-8011 discovery, kind A)", () => {
  // The service re-parses what it is handed, so every accepted body's output
  // must itself be accepted, unchanged.
  const accepted: unknown[] = [
    { summary: "Burst pipe" },
    { source: "PHONE", notes: null },
    { stage: "CONTACTED" },
    { stage: "QUOTED", lostReason: null, inspectionId: null },
    { stage: "LOST", lostReason: "Went with another firm" },
    { stage: "WON", inspectionId: "j-1" },
    { stage: "WON", inspectionId: "j-1", lostReason: null, summary: "Won it" },
  ];
  for (const body of accepted) {
    it(`re-parses ${JSON.stringify(body)} to the same patch`, () => {
      const first = parseLeadUpdate(body);
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(parseLeadUpdate(first.data)).toStrictEqual(first);
    });
  }

  it("refuses a null with no stage, since it would clear nothing and still answer success", () => {
    expect(parseLeadUpdate({ summary: "x", lostReason: null })).toMatchObject({
      ok: false,
      fields: { lostReason: expect.any(String) },
    });
    expect(parseLeadUpdate({ inspectionId: null })).toMatchObject({
      ok: false,
      fields: { inspectionId: expect.any(String) },
    });
  });
});
