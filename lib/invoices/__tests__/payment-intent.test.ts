// @vitest-environment jsdom
import { beforeEach, expect, it } from "vitest";
import { clearPaymentIntent, readPaymentIntents, savePaymentIntent } from "../payment-intent";

const sent = (key: string) => ({ key, details: key, body: "{}" });
beforeEach(() => localStorage.clear());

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
