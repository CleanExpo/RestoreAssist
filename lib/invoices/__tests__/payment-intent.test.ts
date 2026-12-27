// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  choosePaymentIntent,
  clearPaymentIntent,
  readPaymentIntents,
  savePaymentIntent,
} from "../payment-intent";

const sent = (key: string) => ({ key, details: key, body: "{}" });
beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

it("clears only the payment that was answered", () => {
  expect(savePaymentIntent("inv_1", sent("a"))).toBe(true);
  // Another tab sends its own while the first one is being answered.
  savePaymentIntent("inv_1", sent("b"));
  savePaymentIntent("inv_10", sent("c"));
  clearPaymentIntent("inv_1", "a");
  expect(readPaymentIntents("inv_1")).toEqual([sent("b")]);
  expect(readPaymentIntents("inv_10")).toEqual([sent("c")]);
});

it("passes over anything that is not a payment", () => {
  localStorage.setItem("invoice-payment:inv_1:x", "not json");
  localStorage.setItem("invoice-payment:inv_1:y", "{}");
  savePaymentIntent("inv_1", sent("a"));
  expect(readPaymentIntents("inv_1")).toEqual([sent("a")]);
});

/** Web Locks as the browser runs them: one holder per name, in turn. */
function stubLocks() {
  const last = new Map<string, Promise<unknown>>();
  const request = <T>(name: string, work: () => Promise<T>) => {
    const turn = (last.get(name) ?? Promise.resolve()).then(work);
    last.set(name, turn.catch(() => {}));
    return turn;
  };
  vi.stubGlobal("navigator", { locks: { request } });
  return request;
}

it("waits for another tab that is still choosing, then uses its key", async () => {
  const request = stubLocks();
  const typed = { amount: 3000, reference: null };
  let finish = () => {};
  const otherTab = request("invoice-payment:inv_1", async () => {
    await new Promise<void>((resolve) => (finish = resolve));
    savePaymentIntent("inv_1", {
      key: "other-tab",
      details: JSON.stringify(typed),
      body: "{}",
    });
  });
  const mine = choosePaymentIntent("inv_1", typed, 11000);
  await new Promise((resolve) => setTimeout(resolve));
  expect(readPaymentIntents("inv_1")).toEqual([]);
  finish();
  await otherTab;
  expect(await mine).toMatchObject({ intent: { key: "other-tab" } });
  expect(readPaymentIntents("inv_1")).toHaveLength(1);
});

it.each([true, false])("gives two tries at once one key (Web Locks: %s)", async (locks) => {
  if (locks) stubLocks();
  const pay = () => choosePaymentIntent("inv_1", { amount: 3000 }, 11000);
  const [first, second] = await Promise.all([pay(), pay()]);
  expect(first).toHaveProperty("intent.key");
  expect(second).toEqual(first);
});
