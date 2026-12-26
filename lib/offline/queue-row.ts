/**
 * RA-7968 - the one way to change a stored queue row.
 *
 * Reads the row, decides and writes in a single transaction, so a copy read
 * before a request went out is never written back over what happened since. A row
 * that has gone stays gone.
 *
 * `decide` gets the row as it is now and returns the new row, "delete", or
 * undefined to leave it alone. Resolves true once a change is committed.
 */
export function changeQueueRow<Row>(
  db: IDBDatabase,
  storeName: string,
  id: string,
  decide: (current: Row) => Row | "delete" | undefined,
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    const store = tx.objectStore(storeName);
    let changed = false;
    const read = store.get(id) as IDBRequest<Row | undefined>;
    read.onsuccess = () => {
      if (read.result === undefined) return;
      const next = decide(read.result);
      if (next === undefined) return;
      changed = true;
      if (next === "delete") store.delete(id);
      else store.put(next);
    };
    tx.oncomplete = () => resolve(changed);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("The change was not saved"));
  });
}
