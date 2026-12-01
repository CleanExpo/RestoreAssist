import { describe, expect, it } from "vitest";
import { droppedRowIds } from "../draft-snapshot-rows";

// RA-8756: the one rule every draft-save child list deletes by.
describe("droppedRowIds", () => {
  it("names only rows the form loaded and no longer holds", () => {
    expect(droppedRowIds(["a", "b", "c"], ["b", "new"])).toEqual(["a", "c"]);
  });

  it("never names a row the form did not load, whatever it holds", () => {
    expect(droppedRowIds([], ["b"])).toEqual([]);
    expect(droppedRowIds(["a"], ["a"])).toEqual([]);
  });

  it("names nothing when the client did not say what it loaded", () => {
    expect(droppedRowIds(undefined, [])).toEqual([]);
    expect(droppedRowIds(undefined, ["a"])).toEqual([]);
  });

  it("names each dropped row once", () => {
    expect(droppedRowIds(["a", "a"], [])).toEqual(["a"]);
  });
});
