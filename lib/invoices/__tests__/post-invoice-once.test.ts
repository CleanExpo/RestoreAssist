// @vitest-environment jsdom
/** One form makes one invoice, and another form makes another. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let keys: string[];
let answer: () => Response;
const made = (id: string) => () => Response.json({ invoice: { id }, variation: { id } }, { status: 201 });

/** A tab: its own copy of the page's code, and its own session storage. */
async function tab(kept: Record<string, string> = {}) {
  vi.resetModules();
  sessionStorage.clear();
  for (const [name, value] of Object.entries(kept)) sessionStorage.setItem(name, value);
  return import("../post-invoice-once");
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  keys = [];
  answer = made("inv_1");
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    keys.push(new Headers(init.headers).get("Idempotency-Key")!);
    return answer();
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("takes a tab duplicated before the first save for the same form", async () => {
  const first = await tab();
  first.openInvoiceForm("u1");
  first.openVariationForm("u1", "inv_1");
  const copied = { ...sessionStorage };
  await first.postInvoiceOnce("u1", { total: 1 });
  await first.postVariationOnce("u1", "inv_1", { total: 1 });
  const second = await tab(copied);
  second.openInvoiceForm("u1");
  second.openVariationForm("u1", "inv_1");
  await second.postInvoiceOnce("u1", { total: 1 });
  await second.postVariationOnce("u1", "inv_1", { total: 1 });
  expect(keys[2]).toBe(keys[0]);
  expect(keys[3]).toBe(keys[1]);
});

it("takes the next one typed in the same form for another", async () => {
  const { openInvoiceForm, postInvoiceOnce } = await tab();
  const close = openInvoiceForm("u1");
  await postInvoiceOnce("u1", { total: 1 });
  await postInvoiceOnce("u1", { total: 1 });
  close();
  openInvoiceForm("u1");
  await postInvoiceOnce("u1", { total: 1 });
  expect(new Set(keys).size).toBe(3);
});

it("keeps forms apart in a browser that keeps nothing for a tab", async () => {
  const { postInvoiceOnce } = await tab();
  const refuse = () => {
    throw new DOMException("No", "SecurityError");
  };
  const real = Storage.prototype.getItem;
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, name) {
    return this === sessionStorage ? refuse() : real.call(this, name);
  });
  await postInvoiceOnce("u1", { total: 1 });
  await postInvoiceOnce("u1", { total: 1 });
  expect(keys[1]).not.toBe(keys[0]);
  // A lost answer still goes out again under its own key.
  answer = () => {
    throw new TypeError("Failed to fetch");
  };
  await postInvoiceOnce("u1", { total: 1 });
  answer = made("inv_3");
  await postInvoiceOnce("u1", { total: 1 });
  expect(keys[3]).toBe(keys[2]);
});

it("forgets one that was made once its day is over, whatever it was made from", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-01T00:00:00Z") });
  const { postVariationOnce } = await tab();
  await postVariationOnce("u1", "inv_1", { total: 1 });
  await postVariationOnce("u1", "inv_2", { total: 1 });
  expect(localStorage).toHaveLength(2);
  vi.setSystemTime(new Date("2027-01-03T00:00:00Z"));
  await postVariationOnce("u1", "inv_3", { total: 1 });
  expect(Object.keys(localStorage)).toEqual([expect.stringContaining(":inv_3:")]);
});

it("does not hold one against the person when what it is made from had changed", async () => {
  const { postVariationOnce } = await tab();
  answer = () => Response.json({ error: { message: "It was changed" } }, { status: 412 });
  expect(await postVariationOnce("u1", "inv_1", { total: 1 })).toEqual({ kind: "changed", message: "It was changed" });
  answer = made("v_1");
  expect(await postVariationOnce("u1", "inv_1", { total: 2 })).toMatchObject({ kind: "made" });
  expect(keys[1]).not.toBe(keys[0]);
});
