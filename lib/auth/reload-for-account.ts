const KEY = "restoreassist-reloaded-for";
const ONCE_IN_MS = 60_000;

/**
 * Fetch this page again for whoever is signed in now (RA-9325). At most once a
 * minute for the same reason, so two answers that disagree can't reload forever.
 */
export function reloadForAccount(reason: string): void {
  try {
    const last = JSON.parse(sessionStorage.getItem(KEY) ?? "null");
    if (last?.reason === reason && Date.now() - last.at < ONCE_IN_MS) return;
    sessionStorage.setItem(KEY, JSON.stringify({ reason, at: Date.now() }));
  } catch {
    return; // Without a record it could loop. The page offers a button instead.
  }
  window.location.reload();
}
