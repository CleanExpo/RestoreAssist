/**
 * Runs the work in one browser tab at a time, for work that shares a name.
 * A browser without Web Locks takes turns through IndexedDB instead: only one
 * tab at a time can hold a write transaction on the same store. With neither,
 * or when a turn can't be had, two tabs could both go ahead, so the work is not
 * done and `noTurns` answers.
 */
export async function oneTabAtATime<T>(name: string, work: () => T, noTurns: () => T): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks) return inTurn(name, work, noTurns);
  let begun = false;
  try {
    return (await locks.request(name, async () => {
      begun = true;
      return work();
    })) as T;
  } catch (error) {
    // What the work itself threw is the caller's. A turn that couldn't be had
    // means nothing was done.
    if (begun) throw error;
    return noTurns();
  }
}

const STORE = "turns";

function openTurns(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open("one-tab-at-a-time", 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function inTurn<T>(name: string, work: () => T, noTurns: () => T): Promise<T> {
  const db = await openTurns();
  if (!db) return noTurns();
  try {
    return await new Promise<T>((resolve, reject) => {
      let done: (() => void) | null = null;
      const run = () => {
        if (done) return;
        try {
          const value = work();
          done = () => resolve(value);
        } catch (error) {
          done = () => reject(error);
        }
      };
      const finish = () => {
        // The turn may never have come, and then nothing was done.
        if (done) done();
        else resolve(noTurns());
      };
      try {
        const turn = db.transaction(STORE, "readwrite");
        turn.oncomplete = finish;
        turn.onabort = finish;
        // Answered only once every earlier transaction has finished, and the
        // work is done before this one can finish.
        turn.objectStore(STORE).put(1, name).onsuccess = run;
      } catch {
        // The browser refused the turn, and the work hasn't begun.
        finish();
      }
    });
  } finally {
    db.close();
  }
}
