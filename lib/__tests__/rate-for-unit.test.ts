/** Work is charged at a rate for what it is counted in, or shown as having none. */
import { describe, expect, it } from "vitest";
import { estimateCosts, hasRateFor } from "../nir-cost-estimation";

describe("the rate for what an item is counted in", () => {
  it.each([
    ["install_air_movers", 2, "day", true],
    ["install_air_movers", 1, "job", true],
    ["install_air_movers", 1, "units", true],
    ["extract_standing_water", 3, "job", false],
    ["install_air_movers", 1, "kit", false],
    ["install_air_movers", 5, "hours", false],
    ["remove_carpet", 1, "job", true],
    ["remove_carpet", 1, "unit", false],
    ["something_else", 1, "day", false],
  ])("%s, %i %s: %s", (itemType, quantity, unit, expected) => {
    expect(hasRateFor({ itemType, quantity, unit })).toBe(expected);
  });

  it("is a desiccant dehumidifier's own, not a refrigerant one's", async () => {
    const ask = { description: "Dehumidifier", quantity: 1, unit: "day" };
    const estimate = await estimateCosts(
      [{ itemType: "desiccant_dehumidifier", ...ask }, { itemType: "install_dehumidification", ...ask }], null, null, null,
    );
    const [desiccant, refrigerant] = estimate.items;
    expect(desiccant.warning).toBeUndefined();
    expect(desiccant.rate).toBeGreaterThan(refrigerant.rate ?? 0);
  });
});

describe("how much of it is charged for", () => {
  const line = async (itemType: string, quantity: number | null, unit: string) => {
    const { items: [item] } = await estimateCosts([{ itemType, description: "Gear", quantity, unit }], null, null, null);
    return { quantity: item.quantity, unit: item.unit, priced: (item.subtotal ?? 0) > 0, description: item.description };
  };

  it("is every machine for the usual days, where only the machines were counted", async () => {
    const four = { quantity: 20, unit: "day", priced: true, description: "Gear (4 machines × 5 days)" };
    expect(await line("air_mover", 4, "unit/day")).toEqual(four);
    expect(await line("deploy_air_movers", 4, "units")).toEqual(four);
    for (const written of ["unit/day.", "Units / Day", "units/days", "machines."]) {
      expect(await line("air_mover", 4, written)).toEqual(four);
    }
    expect(await line("lgr_dehumidifier", 1, "unit/day")).toMatchObject({ quantity: 5, description: "Gear (1 machine × 5 days)" });
  });

  it("is the days somebody wrote down, and nothing for none", async () => {
    expect(await line("air_mover", 12, "days")).toMatchObject({ quantity: 12, description: "Gear" });
    expect(await line("air_mover", 12, "unit days")).toMatchObject({ quantity: 12 });
    expect(await line("air_mover", 0, "unit/day")).toMatchObject({ quantity: 0, priced: false });
  });

  it("is the usual amount for a checklist's 1 job", async () => {
    expect(await line("install_dehumidification", 1, "job")).toMatchObject({ quantity: 5 });
    expect(await line("extract_standing_water", 1, "job")).toMatchObject({ quantity: 2 });
    expect(await line("containment_setup", 1, "job")).toMatchObject({ quantity: 1 });
  });
});

describe("work that is on the job under two names", () => {
  const area = { description: "Work", unit: "m²" };
  const price = (items: Parameters<typeof estimateCosts>[0]) => estimateCosts(items, null, null, null);
  const amounts = async (items: Parameters<typeof estimateCosts>[0]) =>
    (await price(items)).items.map(({ subtotal }) => (subtotal ?? 0) > 0);
  const asked = { itemType: "deploy_air_movers", description: "Air movers", quantity: null, unit: "units" };
  const counted = { itemType: "air_mover", description: "Axial", quantity: 4, unit: "unit/day" };

  it("is priced once, where somebody has said how much of it there is", async () => {
    expect(await amounts([asked, counted])).toEqual([false, true]);
    expect(await amounts([counted, asked])).toEqual([true, false]);
    expect((await price([asked, counted])).items[0]).toMatchObject({
      description: "Counted in another line: Air movers", warning: "COUNTED_IN_ANOTHER_LINE",
    });
    expect(await amounts([asked])).toEqual([true]);
  });

  it("keeps the amount and unit that were written on the line that isn't charged", async () => {
    const one = { itemType: "install_air_movers", description: "Air movers", quantity: 1, unit: "job" };
    expect((await price([one, counted])).items[0]).toMatchObject({ quantity: 1, unit: "job", subtotal: 0 });
    expect((await price([asked, counted])).items[0]).toMatchObject({ quantity: 5, unit: "day", subtotal: 0 });
  });

  it("is priced once when nobody has", async () => {
    const one = (itemType: string) => ({ itemType, description: "Treat", quantity: 1, unit: "job" });
    expect(await amounts([one("antimicrobial_treatment"), one("apply_antimicrobial")])).toEqual([true, false]);
  });

  it("is priced for each room, and for each amount", async () => {
    expect(await amounts([{ ...asked, areaId: "hall" }, { ...counted, areaId: "lounge" }])).toEqual([true, true]);
    expect(await amounts([counted, { ...counted, quantity: 2 }])).toEqual([true, true]);
    expect(await amounts([asked, { ...counted, quantity: 0 }])).toEqual([true, false]);
  });

  it("isn't a large job because several things are done to the same floor", async () => {
    const floor = (quantity: number) =>
      price(["remove_carpet", "apply_antimicrobial", "sanitize_materials"].map((itemType) => ({ ...area, itemType, quantity })));
    expect(await floor(25)).toMatchObject({ contingencyPercentage: 10 });
    expect(await floor(51)).toMatchObject({ contingencyPercentage: 11 });
  });

  it("doesn't raise the contingency for work set to none", async () => {
    const test = (quantity: number) =>
      price([{ ...area, itemType: "remove_carpet", quantity: 5 }, { itemType: "mould_testing", description: "Test", quantity, unit: "test" }]);
    expect(await test(0)).toMatchObject({ contingencyPercentage: 10 });
    expect(await test(1)).toMatchObject({ contingencyPercentage: 12 });
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])("has no price at a quantity of %s", async (quantity) => {
    expect((await price([{ ...area, itemType: "remove_carpet", quantity }])).items[0]).toMatchObject({
      quantity: 0, subtotal: 0, warning: "INVALID_QUANTITY",
    });
  });
});
