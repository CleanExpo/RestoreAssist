import { describe, expect, it } from "vitest";
import { readImportResult } from "../import-result";

const unknown = (sent: number) => ({ imported: 0, failed: 0, unknown: sent, problems: [] });

describe("readImportResult", () => {
  it("counts one sent twice as one", () => {
    const body = { success: true, imported: 1, failed: 0, errors: [] };
    expect(readImportResult(200, body, ["a", "a"])).toMatchObject({ imported: 1, unknown: 0 });
  });

  it("takes a refusal it can read as nothing imported", () => {
    expect(readImportResult(403, { error: "Not allowed" }, ["a", "b"])).toEqual({
      imported: 0,
      failed: 2,
      unknown: 0,
      problems: [{ id: "", error: "Not allowed" }],
    });
  });

  it.each([
    ["ran out of time", 408, { error: "Timeout" }],
    ["was given up on", 499, { error: "Closed" }],
    ["was refused in a page that is not an answer", 403, null],
    ["was refused without a word", 422, {}],
    ["gives half a count", 422, { error: "Bad", imported: 1 }],
  ])("does not say nothing was imported when the request %s", (_, status, body) => {
    expect(readImportResult(status, body, ["a", "b"])).toEqual(unknown(2));
  });

  it("asks about a match only when a yes can be tied to who was compared", () => {
    const answer = (match: object) =>
      readImportResult(
        422,
        { success: false, imported: 0, failed: 1, errors: [{ id: "a", error: "Same email", match }] },
        ["a"],
      ).problems[0];
    expect(answer({ clientId: "c", name: "Ann" })).toEqual({ id: "a", error: "Same email" });
    expect(answer({ clientId: "c", name: "Ann", proof: "p" })).not.toHaveProperty("match");
    const match = { clientId: "c", name: "Ann", incoming: "Bob", proof: "p" };
    expect(answer(match)).toEqual({ id: "a", error: "Same email", match });
  });

  it("does not read an explanation it cannot follow as none", () => {
    const body = { success: true, imported: 1, failed: 0, errors: { a: "Import failed" } };
    expect(readImportResult(200, body, ["a"])).toMatchObject({ imported: 0, unknown: 1 });
  });
});
