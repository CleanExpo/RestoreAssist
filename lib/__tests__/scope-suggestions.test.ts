/** Submitting a job suggests the work it still needs, not work that is on it already. */
import { describe, expect, it } from "vitest";
import { suggestScopeItems, type ScopedAlready } from "../scope-suggestions";

const job = {
  category: "2", class: "2", waterSource: "Grey water",
  affectedAreas: [
    { id: "lounge", roomId: "room-1", roomZoneId: "Lounge", affectedSquareFootage: 20, surfaceType: "carpet", moistureLevel: 30 },
    { id: "hall", roomId: null, roomZoneId: "Hall", affectedSquareFootage: 5, surfaceType: "carpet", moistureLevel: 30 },
  ],
};
const on = (itemType: string, over: Partial<ScopedAlready> = {}): ScopedAlready => ({
  itemType, quantity: 3, isSelected: true, areaId: null, roomId: null, ...over,
});
const suggested = (existing: ScopedAlready[]) =>
  new Map(suggestScopeItems(job, existing).map((item) => [item.itemType, item.quantity]));

describe("suggested scope items", () => {
  it("are all of them on a job with none", () => {
    const all = suggested([]);
    expect(all.get("remove_carpet")).toBe(25);
    expect([...all.keys()]).toEqual(expect.arrayContaining(["install_air_movers", "install_dehumidification", "containment_setup"]));
  });

  it.each([
    ["air_mover", "install_air_movers"],
    ["lgr_dehumidifier", "install_dehumidification"],
    ["desiccant_dehumidifier", "install_dehumidification"],
    ["containment_poly", "containment_setup"],
    ["extract_standing_water_truck", "extract_standing_water"],
    ["remove_carpet", "remove_carpet"],
  ])("leave out what is on the job as %s", (there, work) => {
    const before = [...suggested([]).keys()];
    expect([...suggested([on(there)]).keys()]).toEqual(before.filter((type) => type !== work));
  });

  it.each([{ isSelected: false }, { quantity: 0 }])("leave out what somebody took off: %o", (over) => {
    expect(suggested([on("air_mover", over)]).has("install_air_movers")).toBe(false);
  });

  it.each([
    ["area", { areaId: "lounge" }],
    ["room", { roomId: "room-1" }],
    ["drawn room", { sketchRoom: { name: "lounge " } }],
  ])("cover the other rooms when the work is there for one %s", (_, place) => {
    expect(suggested([on("remove_carpet", place)]).get("remove_carpet")).toBe(5);
  });

  it("add nothing once every room has the work", () => {
    const both = [on("remove_carpet", { areaId: "lounge" }), on("remove_carpet", { areaId: "hall" })];
    expect(suggested(both).has("remove_carpet")).toBe(false);
  });
});
