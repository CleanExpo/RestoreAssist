// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { oneTabAtATime, TURN_WAIT_MS } from "@/lib/one-tab-at-a-time";
import {
  choosePaymentIntent,
  clearPaymentIntent,
  readPaymentIntents,
  savePaymentIntent,
} from "../payment-intent";

const INV_1 = { userId: "u_1", invoiceId: "inv_1" };
const INV_10 = { userId: "u_1", invoiceId: "inv_10" };
/** What the browser keeps this person's payments on this invoice under. */
const KEPT = "invoice-payment:u_1:inv_1:";
const sent = (key: string) => ({ key, details: key, body: "{}" });
beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

it("clears only the payment that was answered", () => {
  expect(savePaymentIntent(INV_1, sent("a"))).toBe(true);
  // Another tab sends its own while the first one is being answered.
  savePaymentIntent(INV_1, sent("b"));
  savePaymentIntent(INV_10, sent("c"));
  clearPaymentIntent(INV_1, "a");
  expect(readPaymentIntents(INV_1)).toEqual([sent("b")]);
  expect(readPaymentIntents(INV_10)).toEqual([sent("c")]);
});

it("never shows one person another's payment in the same browser", async () => {
  const other = { ...INV_1, userId: "u_2" };
  const typed = { amount: 3000 };
  const first = await choosePaymentIntent(INV_1, typed, 11000);
  expect(readPaymentIntents(other)).toEqual([]);
  const second = await choosePaymentIntent(other, typed, 11000);
  expect(second).toHaveProperty("intent.key");
  expect(second).not.toEqual(first);
});

it("passes over anything that is not a payment", () => {
  localStorage.setItem(`${KEPT}x`, "not json");
  localStorage.setItem(`${KEPT}y`, "{}");
  savePaymentIntent(INV_1, sent("a"));
  expect(readPaymentIntents(INV_1)).toEqual([sent("a")]);
});

/** Web Locks as the browser runs them: one holder per name, in turn. */
function stubLocks() {
  const last = new Map<string, Promise<unknown>>();
  const request = <T>(name: string, _options: LockOptions, work: () => Promise<T>) => {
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
  const otherTab = request(KEPT, {}, async () => {
    await new Promise<void>((resolve) => (finish = resolve));
    savePaymentIntent(INV_1, {
      key: "other-tab",
      details: JSON.stringify(typed),
      body: "{}",
    });
  });
  const mine = choosePaymentIntent(INV_1, typed, 11000);
  await new Promise((resolve) => setTimeout(resolve));
  expect(readPaymentIntents(INV_1)).toEqual([]);
  finish();
  await otherTab;
  expect(await mine).toMatchObject({ intent: { key: "other-tab" } });
  expect(readPaymentIntents(INV_1)).toHaveLength(1);
});

it.each([true, false])("gives two tries at once one key (Web Locks: %s)", async (locks) => {
  if (locks) stubLocks();
  else {
    stubIndexedDB();
    vi.stubGlobal("navigator", {});
  }
  const pay = () => choosePaymentIntent(INV_1, { amount: 3000 }, 11000);
  const [first, second] = await Promise.all([pay(), pay()]);
  expect(first).toHaveProperty("intent.key");
  expect(second).toEqual(first);
});

/**
 * IndexedDB as tabs share it: write transactions on one store run in turn, and
 * each one finishes only after its last answer has been handled.
 */
function stubIndexedDB() {
  let last: Promise<unknown> = Promise.resolve();
  const db = {
    createObjectStore: () => {},
    close: () => {},
    transaction: () => {
      const put: { onsuccess?: () => void } = {};
      const turn: { oncomplete?: () => void; objectStore: () => object } = {
        objectStore: () => ({ put: () => put }),
      };
      last = last.then(async () => {
        await new Promise((resolve) => setTimeout(resolve));
        put.onsuccess?.();
        await new Promise((resolve) => setTimeout(resolve));
        turn.oncomplete?.();
      });
      return turn;
    },
  };
  vi.stubGlobal("indexedDB", {
    open: () => {
      const request: { onsuccess?: () => void; result: object } = { result: db };
      setTimeout(() => request.onsuccess?.());
      return request;
    },
  });
}

it("takes turns between tabs in a browser without Web Locks", async () => {
  stubIndexedDB();
  vi.stubGlobal("navigator", {});
  // Each tab reads before the other's note can be seen, unless it waits its turn.
  const seen: number[] = [];
  const work = () => {
    seen.push(readPaymentIntents(INV_1).length);
    savePaymentIntent(INV_1, sent(String(seen.length)));
  };
  const first = oneTabAtATime("pay", work, () => {});
  const second = oneTabAtATime("pay", work, () => {});
  expect(seen).toEqual([]);
  await Promise.all([first, second]);
  expect(seen).toEqual([0, 1]);
  await expect(oneTabAtATime("pay", () => { throw new Error("no"); }, () => {})).rejects.toThrow("no");
});

it("sends nothing when the browser has no way to take turns", async () => {
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("indexedDB", { open: () => { throw new Error("blocked"); } });
  const work = vi.fn(() => "sent");
  expect(await oneTabAtATime("pay", work, () => "not-kept")).toBe("not-kept");
  expect(work).not.toHaveBeenCalled();
  expect(await choosePaymentIntent(INV_1, { amount: 100 }, 100)).toEqual({ refused: "not-kept" });
});

it("says nothing was kept when the browser refuses a turn", async () => {
  vi.stubGlobal("navigator", { locks: { request: async () => { throw new DOMException("no", "SecurityError"); } } });
  expect(await choosePaymentIntent(INV_1, { amount: 3000 }, 11000)).toEqual({ refused: "not-kept" });

  vi.stubGlobal("navigator", {});
  const database = { close: vi.fn(), transaction: () => { throw new Error("unavailable"); } };
  vi.stubGlobal("indexedDB", {
    open: () => {
      const request = { result: database, onsuccess: () => {} };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  });
  expect(await choosePaymentIntent(INV_1, { amount: 3000 }, 11000)).toEqual({ refused: "not-kept" });
  expect(database.close).toHaveBeenCalled();
});

it("passes on what the work itself threw, and doesn't do it again", async () => {
  stubLocks();
  const work = vi.fn(() => { throw new Error("mine"); });
  await expect(oneTabAtATime("x", work, () => "none")).rejects.toThrow("mine");
  expect(work).toHaveBeenCalledOnce();
});

it.each([
  ["never answers", () => {}],
  ["says another tab is in the way", (request: { onblocked?: () => void }) => request.onblocked?.()],
])("does nothing when the browser's storage %s, then or later", async (_name, answer) => {
  vi.useFakeTimers();
  try {
    vi.stubGlobal("navigator", {});
    const close = vi.fn();
    const request: { onsuccess?: () => void; onblocked?: () => void; result: object } = { result: { close } };
    vi.stubGlobal("indexedDB", {
      open: () => {
        queueMicrotask(() => answer(request));
        return request;
      },
    });
    const work = vi.fn(() => "sent");
    const turn = oneTabAtATime("pay", work, () => "not-kept");
    await vi.advanceTimersByTimeAsync(TURN_WAIT_MS);
    expect(await turn).toBe("not-kept");
    request.onsuccess?.();
    expect(close).toHaveBeenCalled();
    expect(work).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("gives up a turn that never comes, and doesn't do the work later", async () => {
  vi.useFakeTimers();
  try {
    vi.stubGlobal("navigator", {});
    const put: { onsuccess?: () => void } = {};
    const turn: { onabort?: () => void; abort: () => void; objectStore: () => object } = {
      abort: () => turn.onabort?.(),
      objectStore: () => ({ put: () => put }),
    };
    const request: { onsuccess?: () => void; result: object } = { result: { close: () => {}, transaction: () => turn } };
    vi.stubGlobal("indexedDB", {
      open: () => {
        queueMicrotask(() => request.onsuccess?.());
        return request;
      },
    });
    const work = vi.fn(() => "sent");
    const answer = oneTabAtATime("pay", work, () => "not-kept");
    await vi.advanceTimersByTimeAsync(TURN_WAIT_MS);
    expect(await answer).toBe("not-kept");
    expect(work).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("takes turns another way when the browser won't even say if it has Web Locks", async () => {
  stubIndexedDB();
  vi.stubGlobal("navigator", {
    get locks() {
      throw new DOMException("no", "SecurityError");
    },
  });
  expect(await oneTabAtATime("pay", () => "sent", () => "not-kept")).toBe("sent");
});

it("does nothing when a turn never comes from Web Locks", async () => {
  vi.useFakeTimers();
  try {
    vi.stubGlobal("navigator", {
      locks: {
        request: (_name: string, { signal }: LockOptions) =>
          new Promise((_done, refuse) => signal!.addEventListener("abort", () => refuse(signal!.reason))),
      },
    });
    const chosen = choosePaymentIntent(INV_1, { amount: 3000 }, 11000);
    await vi.advanceTimersByTimeAsync(TURN_WAIT_MS);
    expect(await chosen).toEqual({ refused: "not-kept" });
  } finally {
    vi.useRealTimers();
  }
});
