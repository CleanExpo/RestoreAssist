/** What scripts/reconcile-stripe-subscriptions.ts was asked to do. */
export interface ReconcileArgs {
  apply: boolean;
  /** Only the account of this Stripe customer. */
  customer: string | null;
  /** At most this many accounts. Null is all of them. */
  max: number | null;
}

/** Refuses what it can't read, so that a slip never widens what is changed. */
export function reconcileArgs(args: string[]): ReconcileArgs {
  const asked: ReconcileArgs = { apply: false, customer: null, max: null };
  const rest = [...args];
  const given = new Set<string>();
  while (rest.length > 0) {
    const arg = rest.shift() as string;
    const [flag, ...joined] = arg.split("=");
    // The second of two would quietly take the place of the first.
    if (given.has(flag)) throw new Error(`${flag} is given twice`);
    given.add(flag);
    const value = () => {
      const next = joined.length > 0 ? joined.join("=") : rest.shift();
      if (!next || next.startsWith("--")) throw new Error(`${flag} needs a value`);
      return next;
    };
    if (arg === "--apply") asked.apply = true;
    else if (flag === "--customer") asked.customer = value();
    else if (flag === "--max") {
      const most = value();
      if (!/^[1-9]\d{0,8}$/.test(most)) {
        throw new Error(`--max needs a whole number above 0, not ${most}`);
      }
      asked.max = Number(most);
    } else throw new Error(`Unknown option ${arg}`);
  }
  return asked;
}
