import { describe, expect, it } from "vitest";
import {
  affectedAreaFormChanged,
  COMPARED_AREA_FIELDS,
  type AffectedAreaFormValues,
} from "@/lib/inspection/affected-area-form";

const BLANK: AffectedAreaFormValues = {
  roomType: "Living Room",
  roomName: "",
  length: 0,
  width: 0,
  height: 2.7,
  affectedSquareFootage: 0,
  materials: [],
  waterSource: "Clean Water",
  timeSinceLoss: 0,
  originalDescription: null,
};

// One row per field the technician sets. Dropping any field from the rule
// turns exactly its row red.
const ONE_FIELD_TYPED: Array<[string, Partial<AffectedAreaFormValues>]> = [
  ["roomType", { roomType: "Bedroom" }],
  ["roomName", { roomName: "Rear Lounge" }],
  ["length", { length: 4 }],
  ["width", { width: 3 }],
  ["height", { height: 2.4 }],
  ["materials", { materials: ["Carpet"] }],
  ["waterSource", { waterSource: "Grey Water" }],
  ["timeSinceLoss", { timeSinceLoss: 12 }],
  ["originalDescription", { originalDescription: "Stain under the window" }],
  ["recalculateArea", { recalculateArea: true }],
];

describe("affectedAreaFormChanged", () => {
  it("covers every compared field with a row", () => {
    expect(ONE_FIELD_TYPED.map(([field]) => field)).toEqual([...COMPARED_AREA_FIELDS]);
  });

  it.each(ONE_FIELD_TYPED)("is true when only %s differs from the baseline", (_field, change) => {
    expect(affectedAreaFormChanged({ ...BLANK, ...change }, BLANK)).toBe(true);
  });

  it("is false for the untouched form, which is never empty", () => {
    expect(affectedAreaFormChanged({ ...BLANK }, BLANK)).toBe(false);
  });

  it("ignores the derived area, which an effect rewrites from length and width", () => {
    expect(affectedAreaFormChanged({ ...BLANK, affectedSquareFootage: 129.17 }, BLANK)).toBe(false);
  });

  it("treats materials as a set", () => {
    const baseline = { ...BLANK, materials: ["Carpet", "Tiles"] };
    expect(affectedAreaFormChanged({ ...BLANK, materials: ["Tiles", "Carpet"] }, baseline)).toBe(false);
    expect(affectedAreaFormChanged({ ...BLANK, materials: ["Tiles"] }, baseline)).toBe(true);
  });

  it("ignores surrounding spaces in the room name and null versus empty note", () => {
    const baseline = { ...BLANK, roomName: "Bedroom 2" };
    expect(affectedAreaFormChanged({ ...BLANK, roomName: " Bedroom 2 " }, baseline)).toBe(false);
    expect(affectedAreaFormChanged({ ...BLANK, originalDescription: "" }, BLANK)).toBe(false);
  });

  it("treats an absent recalculation choice as not chosen", () => {
    expect(affectedAreaFormChanged({ ...BLANK, recalculateArea: false }, BLANK)).toBe(false);
  });

  it("compares an edit with the room it loaded, not with a blank form", () => {
    const loaded: AffectedAreaFormValues = {
      ...BLANK, roomType: "Kitchen", roomName: "Kitchen", length: 2, width: 5,
      height: 2.4, materials: ["Carpet"], timeSinceLoss: 4,
    };
    expect(affectedAreaFormChanged({ ...loaded }, loaded)).toBe(false);
    expect(affectedAreaFormChanged({ ...loaded, length: 6 }, loaded)).toBe(true);
  });
});
