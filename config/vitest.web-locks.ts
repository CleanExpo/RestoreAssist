/**
 * Every browser the app runs in has Web Locks, and jsdom has none. One holder
 * for each name, in turn. A test of a browser without them stubs `navigator`.
 */
if (typeof document !== "undefined" && !navigator.locks) {
  const last = new Map<string, Promise<unknown>>();
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request: (name: string, ...rest: unknown[]) => {
        const work = rest.at(-1) as (lock: { name: string }) => unknown;
        const turn = (last.get(name) ?? Promise.resolve()).then(() => work({ name }));
        last.set(name, turn.catch(() => {}));
        return turn;
      },
    },
  });
}
