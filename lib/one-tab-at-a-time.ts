/**
 * Runs the work in one browser tab at a time, for work that shares a name.
 * Browsers without Web Locks run it straight away, so the server must still
 * refuse what two tabs could send together.
 */
export function oneTabAtATime<T>(name: string, work: () => T): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  return locks
    ? (locks.request(name, async () => work()) as Promise<T>)
    : Promise.resolve(work());
}
