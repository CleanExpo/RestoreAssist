import { expect, it } from "vitest";
import { reconcileArgs } from "../reconcile-args";

it("looks at everyone and changes nothing unless it is told to", () => {
  expect(reconcileArgs([])).toEqual({ apply: false, customer: null, max: null });
  const asked = { apply: true, customer: "cus_1", max: 5 };
  expect(reconcileArgs(["--apply", "--customer=cus_1", "--max=5"])).toEqual(asked);
  expect(reconcileArgs(["--max", "5", "--customer", "cus_1", "--apply"])).toEqual(asked);
});

it.each([
  ["--max=5x"],
  ["--max=0"],
  ["--max=-3"],
  ["--max=1.5"],
  ["--max="],
  ["--max"],
  ["--max --apply"],
  ["--customer"],
  ["--customer="],
  ["--aply"],
  ["cus_1"],
  ["--apply --apply"],
  ["--max=5 --max=50"],
  ["--customer=cus_1 --customer cus_2"],
])("refuses %s instead of changing more than was asked", (line) => {
  expect(() => reconcileArgs(line.split(" "))).toThrow();
});
