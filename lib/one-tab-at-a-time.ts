/**
 * Runs the work in one browser tab at a time, for work that shares a name.
 * A browser without Web Locks takes turns through IndexedDB instead: only one
 * tab at a time can hold a write transaction on the same store. With neither,
 * the work runs straight away, so the server must still refuse what two tabs
 * could send together.
 */
export function oneTabAtATime<T>(name: string, work: () => T): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (locks) return locks.request(name, async () => work()) as Promise<T>;
  return inTurn(name, work);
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

async function inTurn<T>(name: string, work: () => T): Promise<T> {
  const db = await openTurns();
  if (!db) return work();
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
        // If the turn never came, the work is done without one.
        run();
        done?.();
      };
      const turn = db.transaction(STORE, "readwrite");
      turn.oncomplete = finish;
      turn.onabort = finish;
      // Answered only once every earlier transaction has finished, and the
      // work is done before this one can finish.
      turn.objectStore(STORE).put(1, name).onsuccess = run;
    });
  } finally {
    db.close();
  }
}
