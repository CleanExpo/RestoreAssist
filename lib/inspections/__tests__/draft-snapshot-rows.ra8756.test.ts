import { describe, expect, it } from "vitest";
import { droppedRowIds, unclaimedRowIds } from "../draft-snapshot-rows";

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

// RA-8756 (discovery round): the same rule bounds which stored rows a save may
// write. A stored row the form holds but never named as loaded is not its own.
describe("unclaimedRowIds", () => {
  it("names a stored row the form holds without having loaded it", () => {
    expect(unclaimedRowIds([], ["stored"])).toEqual(["stored"]);
    expect(unclaimedRowIds(["a"], ["a", "stored"])).toEqual(["stored"]);
  });

  it("names nothing when every stored row it holds was loaded", () => {
    expect(unclaimedRowIds(["a", "b"], ["a", "b"])).toEqual([]);
    expect(unclaimedRowIds(["a"], [])).toEqual([]);
  });

  it("treats a list the client did not name as claiming nothing", () => {
    expect(unclaimedRowIds(undefined, ["stored"])).toEqual(["stored"]);
    expect(unclaimedRowIds(undefined, [])).toEqual([]);
  });
});
