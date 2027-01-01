/**
 * What an interview keeps on this device: what was typed and not saved yet, in
 * this tab, and the safety copy of the answers.
 */
export const UNSAVED_PREFIX = "ra-interview-unsaved:";
export const AUTOSAVE_PREFIX = "ra-interview-autosave:";
const START_PREFIX = "ra-interview-start:";
const SIGNED_OUT = "ra-interview-signed-out";
/** Whose the rest are: the copies and attempts do not say so themselves. */
const WHOSE = "ra-interview-account";

/** What storage would not take. It lasts as long as the page is not reloaded. */
const onlyHere = new Map<string, string>();

/** Whose attempts the open page has. */
let startKeysOf: string | null = null;

function keysOf(storage: Storage): string[] {
  return Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? "");
}

export function readUnsaved(name: string): string | null {
  const here = onlyHere.get(name);
  if (here !== undefined) return here;
  try {
    return window.sessionStorage.getItem(name);
  } catch {
    return null;
  }
}

/** Keeps it, or forgets it when it is null. Gives whether a reload would too. */
export function writeUnsaved(name: string, value: string | null): boolean {
  try {
    if (value === null) window.sessionStorage.removeItem(name);
    else window.sessionStorage.setItem(name, value);
    onlyHere.delete(name);
    return true;
  } catch {
    if (value === null) onlyHere.delete(name);
    else onlyHere.set(name, value);
    try {
      // Nothing is better than an older one that looks like the newest.
      window.sessionStorage.removeItem(name);
    } catch {
      // Storage is switched off, so there is no older one.
    }
    return value === null;
  }
}

/**
 * Names the last sign-out on this device, in any tab. What is kept says which
 * one it came after, so that it goes with the next one. The time would not do:
 * a clock can be put back.
 */
export function lastSignOut(): string {
  try {
    return window.localStorage.getItem(SIGNED_OUT) ?? "";
  } catch {
    return "";
  }
}

/** The keys of attempts not yet answered, for when storage is switched off. */
const startKeys = new Map<string, string>();

/**
 * The key for one attempt at starting an interview. It outlasts a reload, so
 * trying again after a lost reply opens the same interview, not a second one.
 * Without storage it lasts as long as the page, so trying again there does too.
 * It never outlasts a sign-out, in this tab or another.
 */
export function startAttempt(body: string): { key: string; done: () => void } {
  const name = `${START_PREFIX}${body}`;
  const since = `${lastSignOut()}|`;
  let kept = startKeys.get(name);
  try {
    kept = window.sessionStorage.getItem(name) ?? kept;
  } catch {
    // Storage can be switched off.
  }
  const key = kept?.startsWith(since) ? kept.slice(since.length) : crypto.randomUUID();
  startKeys.set(name, since + key);
  try {
    window.sessionStorage.setItem(name, since + key);
  } catch {
    // The page keeps it.
  }
  return {
    key,
    done: () => {
      startKeys.delete(name);
      try {
        window.sessionStorage.removeItem(name);
      } catch {
        // It was never stored.
      }
    },
  };
}

function forget(storage: () => Storage, gone: (key: string) => boolean) {
  try {
    const from = storage();
    for (const key of keysOf(from)) if (gone(key)) from.removeItem(key);
  } catch {
    // Storage can be switched off.
  }
}

/** Somebody signed out: nothing of their interviews stays on this device. */
export function forgetInterviewCopies(): void {
  if (typeof window === "undefined") return;
  onlyHere.clear();
  startKeys.clear();
  forget(
    () => window.sessionStorage,
    (key) => key.startsWith(UNSAVED_PREFIX) || key.startsWith(START_PREFIX),
  );
  forget(() => window.localStorage, (key) => key.startsWith(AUTOSAVE_PREFIX));
  try {
    // Another tab has its own, and goes by this when it is next looked at.
    window.localStorage.setItem(SIGNED_OUT, crypto.randomUUID());
  } catch {
    // Storage can be switched off.
  }
}

/** This person is signed in, so what anybody else typed in this tab goes. */
export function keepOnlyInterviewCopiesOf(userId: string): void {
  if (typeof window === "undefined") return;
  const theirs = (key: string) =>
    key.startsWith(UNSAVED_PREFIX) && !key.startsWith(`${UNSAVED_PREFIX}${userId}:`);
  for (const key of [...onlyHere.keys()]) if (theirs(key)) onlyHere.delete(key);
  forget(() => window.sessionStorage, theirs);
  if (startKeysOf !== null && startKeysOf !== userId) startKeys.clear();
  startKeysOf = userId;
  for (const storage of [() => window.sessionStorage, () => window.localStorage]) {
    try {
      if (storage().getItem(WHOSE) === userId) continue;
      forget(
        storage,
        (key) => key.startsWith(AUTOSAVE_PREFIX) || key.startsWith(START_PREFIX),
      );
      storage().setItem(WHOSE, userId);
    } catch {
      // Storage can be switched off.
    }
  }
}
