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

/** When somebody last signed out on this device, in any tab. */
export function lastSignedOut(): number {
  try {
    return Number(window.localStorage.getItem(SIGNED_OUT)) || 0;
  } catch {
    return 0;
  }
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
  forget(
    () => window.sessionStorage,
    (key) => key.startsWith(UNSAVED_PREFIX) || key.startsWith(START_PREFIX),
  );
  forget(() => window.localStorage, (key) => key.startsWith(AUTOSAVE_PREFIX));
  try {
    // Another tab has its own, and goes by this when it is next looked at.
    window.localStorage.setItem(SIGNED_OUT, String(Date.now()));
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
